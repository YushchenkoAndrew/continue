/** Which task (one request of the user's) an AI edit belongs to, for the task history. */
import { ChatHistoryItem } from "core";
import type { Attempt, TaskRef } from "core/edit/journal/types";
import { BuiltInToolNames } from "core/tools/builtIn";
import { editedPathsOf } from "core/util/compactionLedger";
import { userMessageText } from "./agentPlan";
import { userTaskId } from "./agentRuntime";

const MAX_DESCRIPTION = 120;

/** Tools that change files; their rejections and failures belong in the task history. */
const WRITE_TOOLS = new Set<string>([
  BuiltInToolNames.EditExistingFile,
  BuiltInToolNames.SingleFindAndReplace,
  BuiltInToolNames.MultiEdit,
  BuiltInToolNames.ReplaceLines,
  BuiltInToolNames.InsertLines,
  BuiltInToolNames.ApplyPatch,
  BuiltInToolNames.RenameSymbol,
  BuiltInToolNames.CreateNewFile,
  BuiltInToolNames.CreateRuleBlock,
]);

function userIndexBefore(history: ChatHistoryItem[], index: number): number {
  for (let i = Math.min(index, history.length - 1); i >= 0; i--) {
    if (history[i].message.role === "user") return i;
  }
  return -1;
}

/** The task of the history item at `index` (the latest one by default). */
export function taskRefAt(
  sessionId: string,
  history: ChatHistoryItem[],
  source: TaskRef["source"],
  index: number = history.length - 1,
): TaskRef | undefined {
  const i = userIndexBefore(history, index);
  if (i < 0) return undefined;
  const line = userMessageText(history[i]).trim().split("\n")[0] ?? "";
  return {
    id: `${sessionId}:${userTaskId(history[i], i)}`,
    description:
      line.length > MAX_DESCRIPTION
        ? `${line.slice(0, MAX_DESCRIPTION - 1)}…`
        : line || "Untitled request",
    sessionId,
    source,
  };
}

export function taskRefOfToolCall(
  sessionId: string,
  history: ChatHistoryItem[],
  toolCallId: string,
): TaskRef | undefined {
  let index = history.length - 1;
  while (
    index >= 0 &&
    !history[index].toolCallStates?.some((t) => t.toolCallId === toolCallId)
  ) {
    index--;
  }
  return taskRefAt(sessionId, history, "agent", index < 0 ? undefined : index);
}

export interface TurnReport {
  task: TaskRef;
  outcome: "completed" | "cancelled";
  attempts: Attempt[];
}

/**
 * What to tell the task history about the latest turn, once nothing in it is pending.
 * Undefined while tool calls are waiting or running, or when the turn changed no files.
 */
export function turnReport(
  sessionId: string,
  history: ChatHistoryItem[],
): TurnReport | undefined {
  const start = userIndexBefore(history, history.length - 1);
  if (start < 0) return undefined;
  let writes = false;
  let cancelled = false;
  const attempts: Attempt[] = [];
  for (let i = start + 1; i < history.length; i++) {
    for (const call of history[i].toolCallStates ?? []) {
      if (
        call.status === "generating" ||
        call.status === "generated" ||
        call.status === "calling"
      ) {
        return undefined;
      }
      const tool = call.toolCall.function.name;
      if (!WRITE_TOOLS.has(tool)) continue;
      writes = true;
      if (call.status !== "canceled" && call.status !== "errored") continue;
      cancelled ||= call.status === "canceled";
      attempts.push({
        toolCallId: call.toolCallId,
        tool,
        files: editedPathsOf(tool, call.parsedArgs),
        status: call.status === "canceled" ? "rejected" : "failed",
        note:
          call.status === "errored"
            ? call.output?.[0]?.content.slice(0, 300)
            : undefined,
      });
    }
  }
  const task = taskRefAt(sessionId, history, "agent", start);
  if (!writes || !task) return undefined;
  return {
    task,
    outcome: cancelled ? "cancelled" : "completed",
    attempts,
  };
}
