import type { Tool, ToolCallDelta } from "core";
import { BuiltInToolNames } from "core/tools/builtIn";
import { v4 as uuidv4 } from "uuid";
import type { IIdeMessenger } from "../../context/IdeMessenger";
import { startBudget } from "../../util/taskExecution";
import { DEFAULT_TOOL_SETTING, ToolPolicies } from "../slices/uiSlice";

/** Lines around a place that is named, in files of more tokens than `from`. */
const AROUND = { from: 2_500, before: 40, after: 60 };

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

  const { lines, newPlan, ...where } = ask;
  const res = where.request
    ? await ideMessenger.request("tasks/startingPoints", where)
    : undefined;
  if (!newPlan && (res?.status !== "success" || !res.content)) return undefined;
  const { commit, files, considered } = (res?.status === "success" &&
    res.content) || { commit: undefined, files: [], considered: 0 };
  const call = (name: string, args: Record<string, unknown>) => ({
    id: `first_${uuidv4()}`,
    type: "function" as const,
    function: { name, arguments: JSON.stringify(args) },
  });
  /** Of a long file the lines around the one that is named, not an outline. */
  const part = (f: (typeof files)[number]) => {
    const at =
      (f.long || f.tokens > Math.min(AROUND.from, ask.perFile * 0.6)) &&
      [...(lines ?? [])].find(
        ([p]) => p === f.path || f.path.endsWith(`/${p}`),
      )?.[1];
    return at
      ? {
          startLine: Math.max(1, at - AROUND.before),
          endLine: at + AROUND.after,
        }
      : {};
  };
  const calls = [
    // the list of the user has become a plan: shown once, as any other
    ...(newPlan && allowed(BuiltInToolNames.UpdatePlan)
      ? [call(BuiltInToolNames.UpdatePlan, {})]
      : []),
    ...(commit && allowed(BuiltInToolNames.GitShow)
      ? [
          call(
            BuiltInToolNames.GitShow,
            commit === "HEAD" ? {} : { rev: commit },
          ),
        ]
      : []),
    ...files.map((f) =>
      call(BuiltInToolNames.ReadFile, { filepath: f.path, ...part(f) }),
    ),
  ];
  return calls.length === 0 ? undefined : { calls, considered };
}
