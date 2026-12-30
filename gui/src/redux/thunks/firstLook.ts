import type { Tool, ToolCallDelta } from "core";
import { BuiltInToolNames } from "core/tools/builtIn";
import { v4 as uuidv4 } from "uuid";
import type { IIdeMessenger } from "../../context/IdeMessenger";
import { startBudget } from "../../util/taskExecution";
import { DEFAULT_TOOL_SETTING, ToolPolicies } from "../slices/uiSlice";

export interface FirstLook {
  calls: (ToolCallDelta & { id: string })[];
  considered: number;
}

/**
 * The calls a new task obviously begins with: the commit and the files the request names, and for a
 * test the test file it belongs to with what that file uses. The extension makes them itself, as
 * ordinary tool calls the user can see, so the results are evidence like any other and the model
 * starts with them instead of asking for them one step after the other.
 *
 * Nothing is asked for here that would need the permission of the user.
 */
export async function firstLook(
  ideMessenger: IIdeMessenger,
  sessionId: string,
  tools: Tool[],
  settings: ToolPolicies,
): Promise<FirstLook | undefined> {
  const ask = startBudget(sessionId);
  if (!ask) return undefined;
  const allowed = (name: string) => {
    const tool = tools.find((t) => t.function.name === name);
    return (
      !!tool &&
      (settings[name] ?? tool.defaultToolPolicy ?? DEFAULT_TOOL_SETTING) ===
        "allowedWithoutPermission"
    );
  };
  if (!allowed(BuiltInToolNames.ReadFile)) return undefined;

  const res = await ideMessenger.request("tasks/startingPoints", ask);
  if (res.status !== "success" || !res.content) return undefined;
  const { commit, files, considered } = res.content;
  const call = (name: string, args: Record<string, unknown>) => ({
    id: `first_${uuidv4()}`,
    type: "function" as const,
    function: { name, arguments: JSON.stringify(args) },
  });
  const calls = [
    ...(commit && allowed(BuiltInToolNames.GitShow)
      ? [
          call(
            BuiltInToolNames.GitShow,
            commit === "HEAD" ? {} : { rev: commit },
          ),
        ]
      : []),
    ...files.map((f) => call(BuiltInToolNames.ReadFile, { filepath: f.path })),
  ];
  return calls.length === 0 ? undefined : { calls, considered };
}
