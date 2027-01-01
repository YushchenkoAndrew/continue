import type { ChatHistoryItem, ToolCallState } from "core";
import { BuiltInToolNames } from "core/tools/builtIn";
import { editedPathsOf } from "core/util/compactionLedger";
import { normPath } from "core/util/runtimeState";
import { verificationOf } from "core/util/taskLedger";

/**
 * Edits the model asks for in one step run in parallel, but a file can only be reviewed in one
 * state at a time. Two edits to the same file used to be applied on top of each other while the
 * first diff was still open. Here, an edit waits for the earlier edits of its step to the same
 * files to be decided, then runs against the file as it is by then. Edits to different files are
 * not delayed. The order is the order of the tool calls in the assistant message.
 *
 * Nothing is stored: the earlier edits are found in the chat history, so a stale entry cannot
 * block anyone, and an edit that is no longer `calling` (stopped, rejected) stops waiting.
 */

const POLL_MS = 50;
/** Safety net: a review left open this long stops holding up later edits. */
const MAX_WAIT_MS = 15 * 60 * 1000;

/** Line- and text-based edits are re-validated against the current file; the rest refuse. */
const TEXT_ANCHORED = new Set<string>([
  BuiltInToolNames.SingleFindAndReplace,
  BuiltInToolNames.MultiEdit,
]);

const LINE_BASED = new Set<string>([
  BuiltInToolNames.ReplaceLines,
  BuiltInToolNames.InsertLines,
]);

function pathsOf(st: ToolCallState): string[] {
  return editedPathsOf(st.toolCall.function.name, st.parsedArgs).map(normPath);
}

function sameFile(a: string, b: string): boolean {
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

/** Earlier edit tool calls of the same assistant message that target one of my files. */
export function earlierEdits(
  history: ChatHistoryItem[],
  toolCallId: string,
): ToolCallState[] {
  for (const item of history) {
    const states = item.toolCallStates;
    if (!states) continue;
    const i = states.findIndex((s) => s.toolCallId === toolCallId);
    if (i < 0) continue;
    const mine = pathsOf(states[i]);
    if (mine.length === 0) return [];
    return states
      .slice(0, i)
      .filter((s) => pathsOf(s).some((p) => mine.some((m) => sameFile(p, m))));
  }
  return [];
}

const TESTS_AND_CHECKS = new Set<string>([
  BuiltInToolNames.RunTests,
  BuiltInToolNames.RunChecks,
]);
/** Notes of the agent to itself. */
const RECORDS = new Set<string>([
  BuiltInToolNames.UpdatePlan,
  BuiltInToolNames.SaveTaskState,
  BuiltInToolNames.UpdateProjectMemory,
]);

/** What a call does to the others of its step: nothing, a file, a note, or possibly anything. */
export type Effect = "read" | "edit" | "record" | "run";

export function effectOf(st: ToolCallState): Effect {
  const name = st.toolCall.function.name;
  if (RECORDS.has(name)) return "record";
  if (pathsOf(st).length > 0) return "edit";
  // a question to the user is one, too: what comes after it may depend on the answer
  if (TESTS_AND_CHECKS.has(name) || name === BuiltInToolNames.AskUser)
    return "run";
  return st.tool?.readonly ? "read" : "run";
}

const OPEN = new Set<ToolCallState["status"]>(["generated", "calling"]);

/**
 * The earlier calls of the same step this one has to wait for. The model wrote them in this order,
 * knowing no result of any: reads do not disturb each other and run together. A read waits for an
 * edit of its file; a command, tests and an entry in the plan wait for every change before them; an
 * edit waits for a command and for edits of its file.
 *
 * Calls only ever wait for earlier ones, so they cannot wait for each other in a circle.
 */
export function mustWaitFor(
  history: ChatHistoryItem[],
  toolCallId: string,
): ToolCallState[] {
  const states = history.findLast((h) =>
    h.toolCallStates?.some((s) => s.toolCallId === toolCallId),
  )?.toolCallStates;
  if (!states) return [];
  const i = states.findIndex((s) => s.toolCallId === toolCallId);
  const me = states[i];
  const effect = effectOf(me);
  const target = [me.parsedArgs?.filepath, me.parsedArgs?.path].find(
    (p) => typeof p === "string",
  );
  return states.slice(0, i).filter((other) => {
    if (!OPEN.has(other.status)) return false;
    const theirs = effectOf(other);
    // what comes after a task was closed belongs to the next one
    if (
      other.toolCall.function.name === BuiltInToolNames.UpdatePlan &&
      other.parsedArgs?.item
    )
      return true;
    if (theirs === "read" || theirs === "record") return false;
    // still waits for the user: only what would run on top of it is held back
    if (other.status === "generated" && effect !== "run") return false;
    if (theirs === "run") return true;
    if (effect === "run" || effect === "record") return true;
    // without a file (a search, Git) it may see any
    const files =
      effect === "edit" ? pathsOf(me) : target && [normPath(target)];
    return (
      !files ||
      pathsOf(other).some((p) => files.some((f: string) => sameFile(p, f)))
    );
  });
}

/** Files that calls before this one in the same step have changed. */
export function changedBefore(
  history: ChatHistoryItem[],
  toolCallId: string,
): string[] {
  const states = history.findLast((h) =>
    h.toolCallStates?.some((s) => s.toolCallId === toolCallId),
  )?.toolCallStates;
  const i = states?.findIndex((s) => s.toolCallId === toolCallId) ?? -1;
  return (states ?? [])
    .slice(0, i)
    .filter((s) => s.status === "done")
    .flatMap(pathsOf);
}

/** Whether calls before this one in the same step change something. */
export function changesBefore(
  history: ChatHistoryItem[],
  toolCallId: string,
): boolean {
  const states = history.findLast((h) =>
    h.toolCallStates?.some((s) => s.toolCallId === toolCallId),
  )?.toolCallStates;
  const i = states?.findIndex((s) => s.toolCallId === toolCallId) ?? -1;
  return !!states
    ?.slice(0, i)
    .some((s) => ["edit", "run"].includes(effectOf(s)));
}

/** Tests or checks after an edit of the same step that did not happen: they would test the old code. */
export function runWithoutItsEdit(
  history: ChatHistoryItem[],
  toolCallId: string,
): string | undefined {
  const states = history.findLast((h) =>
    h.toolCallStates?.some((s) => s.toolCallId === toolCallId),
  )?.toolCallStates;
  if (!states) return undefined;
  const i = states.findIndex((s) => s.toolCallId === toolCallId);
  const me = states[i];
  const name = me.toolCall.function.name;
  const tests =
    TESTS_AND_CHECKS.has(name) ||
    (name === BuiltInToolNames.RunTerminalCommand &&
      !!verificationOf(String(me.parsedArgs?.command ?? ""), ""));
  if (!tests || me.parsedArgs?.logId) return undefined;
  const missing = states
    .slice(0, i)
    .find(
      (s) =>
        effectOf(s) === "edit" &&
        (s.status === "errored" || s.status === "canceled"),
    );
  return missing
    ? `Not run: the edit of ${pathsOf(missing)[0]} before it in the same step ${missing.status === "canceled" ? "was rejected" : "failed"}, so this would have tested the code without it.`
    : undefined;
}

/** Runs the calls together, a few at a time, started in the order the model wrote them. */
export async function runTogether<T>(
  calls: T[],
  run: (call: T) => Promise<void>,
  limit = 6,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < calls.length) await run(calls[next++]);
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, calls.length) }, worker),
  );
}

export type WaitResult = "free" | "waited" | "stopped";

/** Resolves when nothing I depend on is open any more (or when I was stopped). */
export async function waitForEarlierCalls(
  getHistory: () => ChatHistoryItem[],
  toolCallId: string,
): Promise<WaitResult> {
  const started = Date.now();
  let waited = false;
  for (;;) {
    const history = getHistory();
    const me = history
      .flatMap((h) => h.toolCallStates ?? [])
      .find((s) => s.toolCallId === toolCallId);
    if (!me || me.status !== "calling") return "stopped";
    if (mustWaitFor(history, toolCallId).length === 0)
      return waited ? "waited" : "free";
    if (Date.now() - started > MAX_WAIT_MS) return "waited";
    waited = true;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

/** After waiting, only edits anchored on exact text can still be right: the lines may have moved. */
export function survivesEarlierEdit(toolName: string): boolean {
  return TEXT_ANCHORED.has(toolName);
}

// ------------------------------------------------------------------ conflicts

function oldTexts(st: ToolCallState): string[] {
  const a = st.parsedArgs as any;
  if (!a) return [];
  if (typeof a.old_string === "string") return [a.old_string];
  if (Array.isArray(a.edits)) {
    return a.edits
      .map((e: any) => e?.old_string)
      .filter((x: unknown) => typeof x === "string");
  }
  return [];
}

function lineRange(st: ToolCallState): [number, number] | undefined {
  const a = st.parsedArgs as any;
  const name = st.toolCall.function.name;
  if (name === BuiltInToolNames.ReplaceLines && Number.isFinite(a?.startLine)) {
    return [a.startLine, Number.isFinite(a.endLine) ? a.endLine : a.startLine];
  }
  if (name === BuiltInToolNames.InsertLines && Number.isFinite(a?.afterLine)) {
    return [a.afterLine, a.afterLine + 1];
  }
  return undefined;
}

/** The same text, or one inside the other when the shorter one is long enough to mean something. */
function sameText(a: string, b: string): boolean {
  if (a.trim() === b.trim()) return a.trim().length > 0;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.trim().length >= 20 && long.includes(short);
}

/**
 * An earlier edit of the same step that accepted or is still open and touches the same place:
 * the same lines, the same text, or a patch over the same file. Refused with a reason; nothing
 * of the earlier edit is touched. Edits that do not overlap are never refused.
 */
export function overlapRefusal(
  history: ChatHistoryItem[],
  toolCallId: string,
): string | undefined {
  const me = history
    .flatMap((h) => h.toolCallStates ?? [])
    .find((s) => s.toolCallId === toolCallId);
  if (!me) return undefined;
  const name = me.toolCall.function.name;
  const myRange = lineRange(me);
  const myTexts = oldTexts(me);
  for (const other of earlierEdits(history, toolCallId)) {
    if (other.status === "canceled" || other.status === "errored") continue;
    const oname = other.toolCall.function.name;
    const file = pathsOf(me)[0] ?? "the file";
    const base = `This ${name} conflicts with ${oname} earlier in the same step on ${file}`;
    if (
      name === BuiltInToolNames.ApplyPatch ||
      oname === BuiltInToolNames.ApplyPatch
    ) {
      return `${base} (a patch and another edit on the same file). Nothing was changed by this call. Fold both into one edit, or wait for the first to be applied and re-read the file.`;
    }
    const r = lineRange(other);
    if (myRange && r && myRange[0] <= r[1] && r[0] <= myRange[1]) {
      return `${base}: both change lines ${Math.max(myRange[0], r[0])}-${Math.min(myRange[1], r[1])}. Nothing was changed by this call. Re-read the file after the first edit and redo this one if it is still needed.`;
    }
    const theirs = oldTexts(other);
    if (
      myTexts.length > 0 &&
      theirs.some((t) => myTexts.some((m) => sameText(t, m)))
    ) {
      return `${base}: both replace the same text. Nothing was changed by this call. Re-read the file after the first edit and redo this one only if it is still needed.`;
    }
  }
  return undefined;
}

export function isLineBased(toolName: string): boolean {
  return LINE_BASED.has(toolName);
}
