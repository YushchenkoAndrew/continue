import { ContextItemWithId, ToolCall } from "core";
import { BuiltInToolNames } from "core/tools/builtIn";
import { PREPARED_CONTEXT_NAME } from "core/util/contextMap";
import { IIdeMessenger } from "../context/IdeMessenger";
import {
  CONTINUE_LEAD,
  isImplementationRequest,
} from "../redux/util/executionGuard";

/**
 * Context preparation at the start of a task: the existing prepare_context tool, run by the
 * extension instead of waiting for the model to think of it. It uses the project index, outlines,
 * import edges and one embedding query, and makes no chat-model call.
 *
 * The result becomes a context item of the user message, so it stays at the same place in every
 * later request of the task (the llama.cpp prompt prefix stays valid) and survives reloads. The
 * runtime state reads the file list back out of it (see agentRuntime).
 */

/** Longest the first model step is held back for preparation. */
const BUDGET_MS = 4000;

export function shouldPrepareContext(params: {
  text: string;
  mode: string;
  toolAvailable: boolean;
}): boolean {
  const { text } = params;
  return (
    params.mode === "agent" &&
    params.toolAvailable &&
    text.trim().length >= 12 &&
    isImplementationRequest(text) &&
    !CONTINUE_LEAD.test(text) // the earlier context of the task still stands
  );
}

export async function prepareTaskContext(
  ideMessenger: IIdeMessenger,
  task: string,
): Promise<ContextItemWithId | undefined> {
  const toolCall: ToolCall = {
    id: `prepare-${Date.now()}`,
    type: "function",
    function: {
      name: BuiltInToolNames.PrepareContext,
      arguments: JSON.stringify({ task: task.slice(0, 1500) }),
    },
  };
  try {
    const res = await Promise.race([
      ideMessenger.request("tools/call", { toolCall }),
      new Promise<undefined>((resolve) =>
        setTimeout(() => resolve(undefined), BUDGET_MS),
      ),
    ]);
    if (!res || res.status !== "success" || res.content.errorMessage)
      return undefined;
    const text = res.content.contextItems[0]?.content;
    if (!text?.trim()) return undefined;
    return {
      id: { providerTitle: "prepared-context", itemId: toolCall.id },
      name: PREPARED_CONTEXT_NAME,
      description: "Files and symbols likely relevant to this task",
      content: `Task context, found automatically from the project (no model involved; verify before relying on it):\n${text}`,
    };
  } catch (e) {
    console.warn("Context preparation failed", e);
    return undefined;
  }
}
