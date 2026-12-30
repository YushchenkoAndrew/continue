import { ChatHistoryItem, Tool, ToolCallState } from "core";
import { BuiltInToolNames } from "core/tools/builtIn";
import { unearnedCompletion } from "../redux/util/executionGuard";
import { blockedWithoutAsking, changedEarlier } from "./taskExecution";

/** How the user can be asked whether a test may run. */
export function waysToAsk(
  tools: Tool[],
  settings: Record<string, string | undefined>,
) {
  const policy = (name: string) => {
    const tool = tools.find((t) => t.function.name === name);
    return tool && (settings[name] ?? tool.defaultToolPolicy);
  };
  const run = policy(BuiltInToolNames.RunTests);
  return {
    runTests:
      run === "allowedWithPermission"
        ? ("asks" as const)
        : run === "allowedWithoutPermission"
          ? ("runs" as const)
          : undefined,
    askUser: !!policy(BuiltInToolNames.AskUser),
  };
}

/** A plan step for an edit may not be marked done before anything was changed. */
export function planProblem(
  sessionId: string,
  history: ChatHistoryItem[],
  call: ToolCallState,
  ways: ReturnType<typeof waysToAsk>,
): string | undefined {
  if (call.toolCall.function?.name !== BuiltInToolNames.UpdatePlan)
    return undefined;
  return (
    (changedEarlier(sessionId, history)
      ? undefined // judged from the task instead, see provenPlan in taskExecution
      : unearnedCompletion(history, call.parsedArgs)) ??
    blockedWithoutAsking(sessionId, history, call.parsedArgs, ways)
  );
}
