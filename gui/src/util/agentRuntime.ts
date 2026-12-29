import { ChatHistoryItem, ToolCallState } from "core";
import { BuiltInToolNames } from "core/tools/builtIn";
import { parseChecklist } from "core/tools/memory/plan";
import {
  PREPARED_CONTEXT_NAME,
  parsePreparedContext,
} from "core/util/contextMap";
import { editedPathsOf, errorMessage } from "core/util/compactionLedger";
import {
  RuntimeState,
  beginTask,
  discoverFiles,
  editDecision,
  editStart,
  markInterrupted,
  newRuntimeState,
  markStale,
  noteFile,
  opBackground,
  opFinish,
  opStart,
  setPlan,
  setStatus,
  settleTurn,
  takeGroupNotes,
  takeOutsideNotes,
} from "core/util/runtimeState";
import { userMessageText } from "./agentPlan";

/**
 * The live Agent Runtime State of each session (see core/util/runtimeState.ts for the model).
 *
 * It is deliberately not in Redux: it changes on every tool call and nothing renders it, so
 * keeping it here avoids a store update (and the re-renders and selector runs that follow) per
 * call. It is a projection of what already exists, not a second record of it: tool states in the
 * chat history say what ran and how it ended, and `fold` copies only the transitions it has not
 * seen yet, looking at the tail of the history, never the whole of it.
 */

const MAX_SESSIONS = 5;
/** History items from the end that `fold` looks at. Anything older was folded by earlier calls. */
const WINDOW = 80;

const stores = new Map<string, RuntimeState>();
const listeners = new Set<(rt: RuntimeState) => void>();

/** Called after any meaningful change (used by persistence). Returns an unsubscribe function. */
export function onRuntimeChange(cb: (rt: RuntimeState) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function emit(rt: RuntimeState, changed: boolean) {
  if (!changed) return;
  for (const cb of listeners) {
    try {
      cb(rt);
    } catch {
      // observers must never break a tool call
    }
  }
}

export function peekRuntime(sessionId: string): RuntimeState | undefined {
  return stores.get(sessionId);
}

export function runtimeFor(sessionId: string): RuntimeState {
  let rt = stores.get(sessionId);
  if (rt) {
    stores.delete(sessionId); // keep insertion order = recency
  } else {
    rt = newRuntimeState(sessionId, Date.now());
  }
  stores.set(sessionId, rt);
  while (stores.size > MAX_SESSIONS) {
    const oldest = stores.keys().next().value;
    if (oldest === undefined) break;
    stores.delete(oldest);
  }
  return rt;
}

/** The recovery note waiting for the next request, if any (not consumed). */
export function peekRecoveryNote(sessionId: string): string {
  return peekRuntime(sessionId)?.recovery ?? "";
}

/** Drop the recovery note once it has been sent with a request. */
export function consumeRecoveryNote(sessionId: string) {
  const rt = peekRuntime(sessionId);
  if (rt?.recovery) {
    rt.recovery = undefined;
    rt.rev++;
    emit(rt, true);
  }
}

/** Use a state restored from disk (see runtimePersistence); saved again as it now stands. */
export function installRuntime(rt: RuntimeState) {
  stores.delete(rt.sessionId);
  stores.set(rt.sessionId, rt);
  while (stores.size > MAX_SESSIONS) {
    const oldest = stores.keys().next().value;
    if (oldest === undefined) break;
    stores.delete(oldest);
  }
  emit(rt, true);
}

export function forgetRuntime(sessionId: string) {
  stores.delete(sessionId);
}

export function userTaskId(item: ChatHistoryItem, index: number): string {
  return (item.message as { id?: string }).id ?? String(index);
}

function filesOf(name: string, args: any): string[] {
  const edits = editedPathsOf(name, args);
  if (edits.length > 0) return edits;
  const p = args?.filepath;
  return typeof p === "string" && p.trim() ? [p.trim()] : [];
}

/** What the terminal tool returns for a command that was left running (see runTerminalCommand). */
const BACKGROUND_RESULT =
  /Started in the background and NOT finished|moved this command to the background/;

/** Tools whose results are bookkeeping, not work: kept out of the operation list. */
const NOT_OPERATIONS = new Set<string>([
  BuiltInToolNames.UpdatePlan,
  BuiltInToolNames.AskUser,
]);

function foldTool(rt: RuntimeState, st: ToolCallState, now: number): boolean {
  const name = st.toolCall.function?.name;
  const id = st.toolCallId;
  if (!name || !id || NOT_OPERATIONS.has(name)) return false;
  const files = filesOf(name, st.parsedArgs);
  let changed = false;

  switch (st.status) {
    case "calling": {
      changed = opStart(
        rt,
        { id, tool: name, args: st.parsedArgs, files },
        now,
      );
      // an edit awaiting the user's review belongs to its edit group from the start
      if (rt.ops.find((o) => o.id === id)?.kind === "edit") {
        changed = editStart(rt, id, files, now, name, st.parsedArgs) || changed;
      }
      return changed;
    }

    case "errored": {
      changed = opStart(
        rt,
        { id, tool: name, args: st.parsedArgs, files },
        now,
      );
      const failed = opFinish(rt, id, "failed", now, errorMessage(st));
      if (rt.ops.find((o) => o.id === id)?.kind === "edit") {
        changed = editStart(rt, id, files, now, name, st.parsedArgs) || changed;
        changed = editDecision(rt, id, "failed", now) || changed;
      }
      return failed || changed;
    }

    case "done": {
      changed = opStart(
        rt,
        { id, tool: name, args: st.parsedArgs, files },
        now,
      );
      if (!opFinish(rt, id, "ok", now)) return changed;
      const op = rt.ops.find((o) => o.id === id);
      if (op?.kind === "read") {
        for (const f of files) noteFile(rt, f, { read: true }, now);
      } else if (op?.kind === "edit") {
        for (const f of files) noteFile(rt, f, { modified: true }, now);
        editStart(rt, id, files, now, name, st.parsedArgs);
        editDecision(rt, id, "accepted", now);
      } else if (
        op?.kind === "terminal" &&
        (st.output ?? []).some((o) => BACKGROUND_RESULT.test(o.content))
      ) {
        // the tool call returned, the process did not necessarily end
        opBackground(rt, id, now);
      }
      return true;
    }

    case "canceled": {
      // only an operation that really started can have been rejected; calls canceled while
      // still generated/generating never ran
      const op = rt.ops.find((o) => o.id === id);
      if (!op) return false;
      const rejected = op.kind === "edit";
      if (!opFinish(rt, id, rejected ? "rejected" : "canceled", now))
        return false;
      if (rejected) {
        editStart(rt, id, files, now, name, st.parsedArgs);
        editDecision(rt, id, "rejected", now);
      }
      return true;
    }

    default:
      return false;
  }
}

/**
 * Bring the runtime state up to date with the chat history. Idempotent and cheap: only the tail
 * is looked at, and every transition it has already recorded is a no-op.
 */
export function foldRuntime(
  sessionId: string,
  history: ChatHistoryItem[],
  now = Date.now(),
  /** Only a model step starting may begin a new task (see runtimeStepStarted). */
  startTask = false,
): RuntimeState {
  const rt = runtimeFor(sessionId);
  const lo = Math.max(0, history.length - WINDOW);
  let userIdx = -1;
  for (let i = history.length - 1; i >= lo; i--) {
    if (history[i].message.role === "user") {
      userIdx = i;
      break;
    }
  }

  let changed = false;
  if (userIdx >= 0) {
    const id = userTaskId(history[userIdx], userIdx);
    if (id !== rt.taskId) {
      // Any other fold sees a request that is not the tracked task (for example the history of
      // a restored session, whose crashed turn was never saved): it must not replace the
      // tracked task, or the recovery information would be lost.
      if (!startTask) return rt;
      changed = beginTask(rt, id, userMessageText(history[userIdx]), now);
      // the files context preparation found for this request (see taskContext)
      const prepared = history[userIdx].contextItems?.find(
        (c) => c.name === PREPARED_CONTEXT_NAME,
      );
      if (prepared) {
        changed =
          discoverFiles(rt, parsePreparedContext(prepared.content), now) ||
          changed;
      }
    }
  }
  if (!rt.taskId) {
    return rt;
  }

  let planContent: string | undefined;
  for (let i = userIdx >= 0 ? userIdx + 1 : lo; i < history.length; i++) {
    for (const st of history[i].toolCallStates ?? []) {
      const name = st.toolCall.function?.name;
      if (name === BuiltInToolNames.UpdatePlan) {
        if (st.status === "done" && st.output?.[0]?.content) {
          planContent = st.output[0].content;
        }
      } else if (name === BuiltInToolNames.AskUser) {
        if (st.status === "calling")
          changed = setStatus(rt, "waiting", now) || changed;
      } else {
        changed = foldTool(rt, st, now) || changed;
      }
    }
  }
  const parsed = planContent ? parseChecklist(planContent) : undefined;
  if (parsed) changed = setPlan(rt, parsed.steps, now) || changed;

  emit(rt, changed);
  return rt;
}

// ------------------------------------------------------------------ lifecycle

/** A model step is about to run (new request, next step after a tool, or a retry). */
export function runtimeStepStarted(
  sessionId: string,
  history: ChatHistoryItem[],
) {
  const rt = foldRuntime(sessionId, history, Date.now(), true);
  if (rt.taskId) emit(rt, setStatus(rt, "running", Date.now()));
}

/** A tool is about to run or has finished: fold it, and a waiting task is running again. */
export function runtimeToolEvent(
  sessionId: string,
  history: ChatHistoryItem[],
) {
  const rt = foldRuntime(sessionId, history);
  if (rt.taskId) emit(rt, setStatus(rt, "running", Date.now()));
}

/**
 * The agent stopped for now. `approval`: it is waiting for the user to accept tool calls.
 * Otherwise it stopped calling tools, and the task is completed only if its work is finished.
 */
export function runtimeTurnEnded(
  sessionId: string,
  history: ChatHistoryItem[],
  reason: "idle" | "approval",
  /** The task is not finished, whatever this turn achieved (see taskExecution). */
  workLeft = false,
) {
  const rt = foldRuntime(sessionId, history);
  if (!rt.taskId) return;
  const now = Date.now();
  emit(
    rt,
    reason === "approval"
      ? setStatus(rt, "waiting", now)
      : settleTurn(rt, now, workLeft),
  );
}

/**
 * The run stopped without finishing: the user canceled it (`failed` false) or a stream error
 * ended it (`failed` true). Running operations are closed as interrupted; nothing is retried.
 */
export function runtimeStopped(
  sessionId: string,
  history: ChatHistoryItem[],
  failed: boolean,
) {
  const rt = foldRuntime(sessionId, history);
  if (!rt.taskId) return;
  const now = Date.now();
  let changed = false;
  if (failed) changed = setStatus(rt, "failed", now);
  changed = markInterrupted(rt, now) || changed;
  emit(rt, changed);
}

// -------------------------------------------------------------------- files

/** The agent's own tool just saw or wrote this file: `fp` is the truth, not an outside change. */
export function runtimeFileSeen(
  sessionId: string,
  filepath: string,
  fp: string,
  kind: { read?: boolean; modified?: boolean; mtime?: number },
) {
  const rt = peekRuntime(sessionId);
  if (!rt?.taskId) return;
  emit(rt, noteFile(rt, filepath, { ...kind, fp, byAgent: true }, Date.now()));
}

/** Context refresh: earlier knowledge of this file may no longer be true. */
export function runtimeMarkStale(
  sessionId: string,
  filepath: string,
  reason: string,
) {
  const rt = peekRuntime(sessionId);
  if (!rt?.taskId) return;
  emit(rt, markStale(rt, filepath, reason, Date.now()));
}

/**
 * What the model has not been told yet: files changed outside it, and edit groups that ended
 * only partly applied. Each is handed over once.
 */
export function runtimeOutsideNotes(sessionId: string): string {
  const rt = peekRuntime(sessionId);
  if (!rt?.taskId) return "";
  const note = [takeOutsideNotes(rt), takeGroupNotes(rt)]
    .filter(Boolean)
    .join("\n");
  if (note) emit(rt, true);
  return note;
}

/** The file changed since the agent last saw it, by something other than the agent. */
export function runtimeFileChangedOutside(
  sessionId: string,
  filepath: string,
  fp: string,
) {
  const rt = peekRuntime(sessionId);
  if (!rt?.taskId) return;
  emit(rt, noteFile(rt, filepath, { fp, external: true }, Date.now()));
}
