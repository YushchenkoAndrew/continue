import { ChatHistoryItem, ToolCallState } from "..";
import { BuiltInToolNames } from "../tools/builtIn";
import { latestPlanFromHistory, parseChecklist } from "../tools/memory/plan";

/**
 * Facts a compaction summary must carry exactly, collected in code instead of being left to the
 * summarizer. Shared by manual (core) and automatic (GUI) compaction. No model call.
 */

const MAX_FILES = 15;
const MAX_ERROR_CHARS = 300;

/** Edit tools that take a single `filepath`. apply_patch is handled separately. */
const EDIT_TOOLS = new Set<string>([
  BuiltInToolNames.EditExistingFile,
  BuiltInToolNames.SingleFindAndReplace,
  BuiltInToolNames.MultiEdit,
  BuiltInToolNames.ReplaceLines,
  BuiltInToolNames.InsertLines,
  BuiltInToolNames.CreateNewFile,
]);

/** Paths an edit tool call targets (empty for other tools). */
export function editedPathsOf(name: string, args: any): string[] {
  if (name === BuiltInToolNames.ApplyPatch) {
    const patch = typeof args?.patch === "string" ? args.patch : "";
    return [
      ...patch.matchAll(/^\*\*\* (?:Update|Add) File:\s*(.+?)\s*$/gm),
    ].map((m) => m[1]);
  }
  const p = args?.filepath;
  return EDIT_TOOLS.has(name) && typeof p === "string" && p.trim()
    ? [p.trim()]
    : [];
}

export function editedPaths(st: ToolCallState): string[] {
  return editedPathsOf(st.toolCall.function.name, st.parsedArgs);
}

/** Files successfully changed, most recently touched first. */
function changedFiles(states: ToolCallState[]): string[] {
  const order = new Map<string, true>();
  for (const st of states) {
    if (st.status !== "done") continue;
    for (const p of editedPaths(st)) {
      order.delete(p); // keep insertion order = recency
      order.set(p, true);
    }
  }
  return [...order.keys()].reverse();
}

export function errorMessage(st: ToolCallState): string {
  const raw = (st.output ?? []).map((o) => o.content).join("\n");
  const m = raw.match(
    /^[^\n]*? failed with the message:\s*([\s\S]*?)(?:\n\nPlease try something else[\s\S]*)?$/,
  );
  const text = (m ? m[1] : raw).replace(/\s+/g, " ").trim();
  return text.length > MAX_ERROR_CHARS
    ? `${text.slice(0, MAX_ERROR_CHARS)} …`
    : text;
}

/**
 * The newest failed tool call, unless a later call of the same tool on the same file succeeded
 * (then the failure was resolved and is not worth carrying).
 */
function lastUnresolvedError(states: ToolCallState[]): string | undefined {
  let e = -1;
  for (let i = states.length - 1; i >= 0; i--) {
    if (states[i].status === "errored") {
      e = i;
      break;
    }
  }
  if (e < 0) return undefined;
  const failed = states[e];
  const name = failed.toolCall.function.name;
  const file = String(failed.parsedArgs?.filepath ?? "");
  const resolved = states
    .slice(e + 1)
    .some(
      (st) =>
        st.status === "done" &&
        st.toolCall.function.name === name &&
        String(st.parsedArgs?.filepath ?? "") === file,
    );
  const message = errorMessage(failed);
  if (resolved || !message) return undefined;
  return `${name}${file ? `(${file})` : ""}: ${message}`;
}

const LEDGER_START =
  /\n\n(?:Current plan \(update with update_plan|Files changed in this task:|Last unresolved tool error:|LATEST USER REQUEST \(verbatim\)|AGENT STATE \(kept by the extension)/;

/**
 * A previous summary without the parts code appended to it. Fed back to a summarizer, those
 * parts would be copied into the new brief and then appended again, duplicating the checklist.
 */
export function stripLedger(summary: string): string {
  const at = summary.search(LEDGER_START);
  return at < 0 ? summary : summary.slice(0, at);
}

/**
 * The runtime state describes the latest task, so it may stand in for the ledger only for a
 * summary that ends inside that task (not one that closes an earlier request).
 */
export function endsInLatestTask(
  history: ChatHistoryItem[],
  endIdx: number,
): boolean {
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].message.role === "user") return endIdx >= i;
  }
  return true;
}

/**
 * Text appended to a compaction summary, covering `history[0..endIdx]`: the latest plan
 * checklist (verbatim, so the model resumes at the right step), the files changed and the last
 * unresolved tool error since the latest user message. Empty when there is nothing to carry.
 */
export function buildCompactionLedger(
  history: ChatHistoryItem[],
  endIdx: number,
): string {
  const upTo = history.slice(0, endIdx + 1);
  let start = 0;
  for (let i = upTo.length - 1; i >= 0; i--) {
    if (upTo[i].message.role === "user") {
      start = i + 1;
      break;
    }
  }
  const states = upTo.slice(start).flatMap((h) => h.toolCallStates ?? []);

  const lines: string[] = [];

  // A plan from this task, or an earlier one that is still unfinished.
  let plan = latestPlanFromHistory(upTo.slice(start));
  if (!plan) {
    const earlier = latestPlanFromHistory(upTo);
    const parsed = earlier ? parseChecklist(earlier) : undefined;
    if (earlier && parsed && parsed.done < parsed.total) plan = earlier;
  }
  if (plan) {
    lines.push(
      `Current plan (update with update_plan, do not recreate):\n${plan}`,
    );
  }

  const files = changedFiles(states);
  if (files.length) {
    const shown = files.slice(0, MAX_FILES).join(", ");
    const more =
      files.length > MAX_FILES ? ` (+${files.length - MAX_FILES} more)` : "";
    lines.push(`Files changed in this task: ${shown}${more}`);
  }

  const error = lastUnresolvedError(states);
  if (error) lines.push(`Last unresolved tool error: ${error}`);

  return lines.join("\n");
}
