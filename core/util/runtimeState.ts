import { redactSecretText } from "../tools/memory/memoryStore";
import { patchPaths } from "../edit/applyPatch/parse";
import { BuiltInToolNames } from "../tools/builtIn";
import { ContextFile, ContextGroup, FileRole, inferRole } from "./contextMap";
import { PlanStep, planProgress, renderChecklist } from "../tools/memory/plan";

/**
 * Agent Runtime State: what the agent has actually done in this session, kept by the extension
 * instead of by the model. The conversation is the reasoning history; this is the execution truth.
 *
 * Pure data and pure functions, no Node or IDE imports (the GUI bundle uses it too). Updates are
 * O(1) per tool call: they mutate the state in place and report whether anything meaningful
 * changed, so callers can skip persisting and re-rendering when nothing did. Nothing here calls
 * a model, and nothing holds file contents or command output.
 *
 * The plan is NOT a second plan implementation: `plan` is only the last checklist `update_plan`
 * returned (the tool still owns task.md and the step semantics).
 */

export type TaskStatus =
  "pending" | "running" | "waiting" | "interrupted" | "completed" | "failed";

export type OpKind = "read" | "search" | "edit" | "terminal" | "other";

export type OpStatus =
  "running" | "ok" | "failed" | "rejected" | "interrupted" | "unverified"; // was running when the session was restored; its real outcome is unknown

export interface RuntimeOp {
  /** toolCallId */
  id: string;
  tool: string;
  kind: OpKind;
  status: OpStatus;
  /** Short digest of the arguments, e.g. a path or the first part of a command. */
  digest: string;
  files: string[];
  error?: string;
  /** Started detached; the extension keeps neither its pid nor its output. */
  background?: boolean;
  /** The model was already told once not to repeat this uncertain operation blindly. */
  warned?: boolean;
}

export interface RuntimeFile {
  path: string;
  read: boolean;
  /** Changed by the agent in this session. */
  modified: boolean;
  /** Changed outside the agent since it was last seen. */
  external: boolean;
  /** Content fingerprint when last seen (a hash, never contents). */
  fp?: string;
  /** Disk modification time when last seen (to notice changes made outside the agent cheaply). */
  mtime?: number;
  /** Why what the agent read earlier may no longer be true. Cleared by reading the file again. */
  stale?: string;
  /** The model was already told about the outside change. */
  noted?: boolean;
  /** From the prepared task context: what the file is and why it was found. */
  role?: FileRole;
  why?: string;
  group?: ContextGroup;
}

export interface RuntimeEdit {
  /** toolCallId of the producing operation. */
  op: string;
  taskId: string;
  files: string[];
  decision: "pending" | "accepted" | "rejected" | "failed";
  /** The user changed the file after this edit was accepted. */
  userModified: boolean;
  /**
   * Edit group: the edits made while the same plan step was active in the same task. Without a
   * plan, the edits of one task form one group. Derived, never chosen by the model.
   */
  group: string;
  /** Text of the plan step that was active when the edit started. */
  step?: string;
  /** 1-based plan step number, when there was a plan. */
  stepNo?: number;
  tool: string;
  /** What the edit does, from its own arguments (e.g. "lines 12-14"); shown in diff review. */
  detail?: string;
  /** The group outcome was already handed to the model. */
  reported?: boolean;
}

export interface RuntimeError {
  op: string;
  tool: string;
  message: string;
}

export interface RuntimeState {
  v: 1;
  sessionId: string;
  taskId: string;
  request: string;
  status: TaskStatus;
  startedAt: number;
  updatedAt: number;
  /** Bumped on every meaningful change; a cheap key for "needs saving / re-render". */
  rev: number;
  plan?: PlanStep[];
  files: RuntimeFile[];
  ops: RuntimeOp[];
  edits: RuntimeEdit[];
  lastError?: RuntimeError;
  lastOk?: { op: string; tool: string };
  /** Set when the state was restored from disk. */
  restored?: boolean;
  /**
   * Recovery note for the next request, captured when a new request replaced an interrupted
   * task. Consumed once (see takeRecoveryNote).
   */
  recovery?: string;
}

export const MAX_OPS = 30;
export const MAX_FILES = 30;
export const MAX_EDITS = 20;
const MAX_REQUEST_CHARS = 400;
const MAX_ERROR_CHARS = 240;
const MAX_DIGEST_CHARS = 70;

// ---------------------------------------------------------------- transitions

/** The only legal task status moves. Everything else is ignored, so stale events cannot win. */
const TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  pending: ["running"],
  running: ["waiting", "interrupted", "completed", "failed"],
  waiting: ["running", "interrupted", "completed"],
  interrupted: ["running"],
  completed: ["running"],
  failed: ["running"],
};

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return from === to || TRANSITIONS[from].includes(to);
}

function touch(rt: RuntimeState, now: number): true {
  rt.rev++;
  rt.updatedAt = now;
  return true;
}

/** Returns true when the status actually changed. */
export function setStatus(
  rt: RuntimeState,
  to: TaskStatus,
  now: number,
): boolean {
  if (rt.status === to || !canTransition(rt.status, to)) return false;
  rt.status = to;
  return touch(rt, now);
}

// ------------------------------------------------------------------ lifecycle

export function newRuntimeState(sessionId: string, now: number): RuntimeState {
  return {
    v: 1,
    sessionId,
    taskId: "",
    request: "",
    status: "pending",
    startedAt: now,
    updatedAt: now,
    rev: 0,
    files: [],
    ops: [],
    edits: [],
  };
}

/**
 * A new user request starts a new task. Per-task data (plan, operations, edits, errors) is
 * reset; the working set carries over, because the files are still what the session knows, and
 * so do operations whose outcome is unknown.
 */
export function beginTask(
  rt: RuntimeState,
  taskId: string,
  request: string,
  now: number,
): boolean {
  if (rt.taskId === taskId) return false; // retry/regenerate of the same request
  // The user is continuing after an interruption or a failure: keep what the model needs to
  // know about it before the per-task data is reset.
  if (rt.taskId && (rt.status === "interrupted" || rt.status === "failed")) {
    rt.recovery = renderRecoveryNote(rt) || undefined;
  } else {
    rt.recovery = undefined;
  }
  rt.taskId = taskId;
  rt.request = clip(request.replace(/\s+/g, " ").trim(), MAX_REQUEST_CHARS);
  rt.startedAt = now;
  rt.plan = undefined;
  // An operation whose outcome is unknown outlives its task, until the model has been told once
  // (see uncertainRepeatRefusal); so does a background process that may still be running.
  rt.ops = rt.ops.filter(
    (o) =>
      (o.background && o.status === "running") ||
      ((o.status === "unverified" || o.status === "interrupted") &&
        (o.kind === "edit" || o.kind === "terminal") &&
        !o.warned),
  );
  rt.edits = [];
  // files only discovered for the previous task are not the working set of this one
  rt.files = rt.files
    .filter((f) => f.read || f.modified)
    .map((f) => ({ ...f, why: undefined, group: undefined }));
  rt.lastError = undefined;
  rt.lastOk = undefined;
  rt.restored = undefined;
  // a finished/failed/interrupted task is superseded by the new one
  rt.status = "running";
  return touch(rt, now);
}

// ----------------------------------------------------------------- operations

const READ_TOOLS = new Set<string>([
  BuiltInToolNames.ReadFile,
  BuiltInToolNames.ReadFileRange,
  BuiltInToolNames.ReadCurrentlyOpenFile,
  BuiltInToolNames.ReadSymbol,
  BuiltInToolNames.FileOutline,
]);
const SEARCH_TOOLS = new Set<string>([
  BuiltInToolNames.GrepSearch,
  BuiltInToolNames.FileGlobSearch,
  BuiltInToolNames.CodebaseTool,
  BuiltInToolNames.FindDefinition,
  BuiltInToolNames.FindReferences,
  BuiltInToolNames.LSTool,
]);
const EDIT_TOOL_NAMES = new Set<string>([
  BuiltInToolNames.EditExistingFile,
  BuiltInToolNames.SingleFindAndReplace,
  BuiltInToolNames.MultiEdit,
  BuiltInToolNames.ReplaceLines,
  BuiltInToolNames.InsertLines,
  BuiltInToolNames.CreateNewFile,
  BuiltInToolNames.ApplyPatch,
  BuiltInToolNames.RenameSymbol,
]);
const TERMINAL_TOOLS = new Set<string>([
  BuiltInToolNames.RunTerminalCommand,
  BuiltInToolNames.RunTests,
  BuiltInToolNames.RunChecks,
]);

export function opKind(tool: string): OpKind {
  if (READ_TOOLS.has(tool)) return "read";
  if (SEARCH_TOOLS.has(tool)) return "search";
  if (EDIT_TOOL_NAMES.has(tool)) return "edit";
  if (TERMINAL_TOOLS.has(tool)) return "terminal";
  return "other";
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Short, single-line description of what a call targets. */
export function digestArgs(tool: string, args: any): string {
  const a = args ?? {};
  const pick =
    a.filepath ??
    a.path ??
    a.command ??
    a.query ??
    a.pattern ??
    a.symbol ??
    a.url;
  if (typeof pick === "string" && pick.trim()) {
    // kept on the disk: a command or an address can hold a password
    const said = tool.startsWith("git_") ? pick : redactSecretText(pick);
    return clip(said.replace(/\s+/g, " ").trim(), MAX_DIGEST_CHARS);
  }
  if (tool === BuiltInToolNames.ApplyPatch && typeof a.patch === "string") {
    const n = patchPaths(a.patch).length;
    return `${n} file${n === 1 ? "" : "s"}`;
  }
  return "";
}

export function normPath(p: string): string {
  return p
    .trim()
    .replace(/^file:\/\//, "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
}

function samePath(a: string, b: string): boolean {
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

/** Start (or re-start) tracking a tool call. An op that already finished is never reopened. */
export function opStart(
  rt: RuntimeState,
  op: { id: string; tool: string; args?: any; files?: string[] },
  now: number,
): boolean {
  const existing = rt.ops.find((o) => o.id === op.id);
  if (existing) return false;
  rt.ops.push({
    id: op.id,
    tool: op.tool,
    kind: opKind(op.tool),
    status: "running",
    digest: digestArgs(op.tool, op.args),
    files: (op.files ?? []).map(normPath).slice(0, 8),
  });
  if (rt.ops.length > MAX_OPS) rt.ops.splice(0, rt.ops.length - MAX_OPS);
  return touch(rt, now);
}

export type OpOutcome = "ok" | "failed" | "rejected" | "canceled";

/**
 * Close an operation. Only the op with this id is touched, and never once it has a real outcome,
 * so a late or duplicate event can never overwrite newer state.
 */
export function opFinish(
  rt: RuntimeState,
  id: string,
  outcome: OpOutcome,
  now: number,
  error?: string,
): boolean {
  const op = rt.ops.find((o) => o.id === id);
  // An op with a real outcome is final. One only presumed interrupted (a cancel) may still be
  // closed by real evidence, e.g. the user accepting its diff later. `unverified` is never
  // closed: for a background process "the tool call returned" says nothing about the process.
  if (!op || (op.status !== "running" && op.status !== "interrupted")) {
    return false;
  }
  if (op.status === "interrupted" && outcome === "canceled") return false; // nothing new
  op.status =
    outcome === "ok"
      ? "ok"
      : outcome === "failed"
        ? "failed"
        : outcome === "rejected"
          ? "rejected"
          : "interrupted";
  if (outcome === "failed") {
    const message = clip(
      (error ?? "").replace(/\s+/g, " ").trim(),
      MAX_ERROR_CHARS,
    );
    op.error = message;
    rt.lastError = { op: id, tool: op.tool, message };
  } else if (outcome === "ok") {
    rt.lastOk = { op: id, tool: op.tool };
    // a later success of the same tool on the same files resolves the earlier error
    const le = rt.lastError;
    if (le && le.tool === op.tool) {
      const failed = rt.ops.find((o) => o.id === le.op);
      if (
        failed &&
        failed.files.length > 0 &&
        failed.files.every((f) => op.files.some((g) => samePath(f, g)))
      ) {
        rt.lastError = undefined;
      }
    }
  }
  return touch(rt, now);
}

export function opBackground(
  rt: RuntimeState,
  id: string,
  now: number,
): boolean {
  const op = rt.ops.find((o) => o.id === id);
  if (!op || op.background) return false;
  op.background = true;
  return touch(rt, now);
}

// ------------------------------------------------------------------ working set

/** Over the cap, files that were only discovered go first, then the least recently touched. */
function trimFiles(rt: RuntimeState) {
  while (rt.files.length > MAX_FILES) {
    const i = rt.files.findIndex((f) => !f.read && !f.modified);
    rt.files.splice(i >= 0 ? i : 0, 1);
  }
}

/** A user change after an accepted agent edit must never be rolled back automatically. */
function markUserModified(rt: RuntimeState, path: string) {
  for (const e of rt.edits) {
    if (e.decision === "accepted" && e.files.some((x) => samePath(x, path))) {
      e.userModified = true;
    }
  }
}

/**
 * Record that a file was read / written / fingerprinted. A fingerprint that differs from the one
 * last seen, without the agent having written it, marks the file as changed externally.
 */
export function noteFile(
  rt: RuntimeState,
  path: string,
  f: {
    read?: boolean;
    modified?: boolean;
    fp?: string;
    /** The agent's own tool produced this observation (its fingerprint is not an outside change). */
    byAgent?: boolean;
    /** Known to have changed outside the agent (e.g. the stale-file guard saw it). */
    external?: boolean;
    mtime?: number;
  },
  now: number,
): boolean {
  const p = normPath(path);
  if (!p) return false;
  const i = rt.files.findIndex((x) => samePath(x.path, p));
  let file: RuntimeFile;
  let changed = false;
  if (i < 0) {
    file = { path: p, read: false, modified: false, external: false };
    changed = true;
  } else {
    file = rt.files[i];
    rt.files.splice(i, 1); // re-inserted at the end: the list stays in recency order
  }
  if (f.read && !file.read) {
    file.read = true;
    changed = true;
  }
  if (f.modified && !file.modified) {
    file.modified = true;
    changed = true;
  }
  if (f.fp !== undefined && f.fp !== file.fp) {
    if (file.fp !== undefined && !f.byAgent && !file.external) {
      file.external = true;
      file.noted = false;
      file.stale =
        "changed outside the agent (the user, a formatter or another tool)";
      markUserModified(rt, p);
    }
    file.fp = f.fp;
    changed = true;
  }
  if (f.external && !file.external) {
    file.external = true;
    file.noted = false;
    file.stale =
      "changed outside the agent (the user, a formatter or another tool)";
    markUserModified(rt, p);
    changed = true;
  }
  if (f.mtime !== undefined && f.mtime !== file.mtime) {
    file.mtime = f.mtime;
    changed = true;
  }
  if (f.read && (file.stale || (f.byAgent && file.external))) {
    // the agent read the file again: it knows the current state
    file.stale = undefined;
    file.external = false;
    changed = true;
  }
  rt.files.push(file);
  trimFiles(rt);
  return changed ? touch(rt, now) : false;
}

/**
 * What the agent read of this file earlier may be out of date (it, or something it depends on,
 * changed). Only files that were read can hold outdated knowledge; others are not touched.
 */
export function markStale(
  rt: RuntimeState,
  path: string,
  reason: string,
  now: number,
): boolean {
  const p = normPath(path);
  const file = rt.files.find((x) => samePath(x.path, p));
  if (!file || !file.read || file.stale === reason) return false;
  file.stale = reason;
  return touch(rt, now);
}

/** Notes about files changed outside the agent that the model has not been told about yet. */
export function takeOutsideNotes(rt: RuntimeState): string {
  const fresh = rt.files.filter((f) => f.external && !f.noted);
  if (fresh.length === 0) return "";
  for (const f of fresh) f.noted = true;
  rt.rev++;
  return `Changed outside your edits since you last read them (the user, a formatter or another tool): ${fresh
    .slice(0, 6)
    .map((f) => f.path)
    .join(", ")}. Read them again before relying on or editing them.`;
}

/**
 * Files found by context preparation enter the working set as "seen, not read". Files already in
 * it keep their state and only learn their role and why; nothing is read or reordered.
 */
export function discoverFiles(
  rt: RuntimeState,
  found: ContextFile[],
  now: number,
): boolean {
  let changed = false;
  for (const c of found) {
    const p = normPath(c.path);
    if (!p) continue;
    const file = rt.files.find((x) => samePath(x.path, p));
    if (file) {
      if (!file.why) {
        file.why = c.why;
        file.group = c.group;
        file.role = c.role;
        changed = true;
      }
    } else {
      rt.files.push({
        path: p,
        read: false,
        modified: false,
        external: false,
        role: c.role,
        why: c.why,
        group: c.group,
      });
      changed = true;
    }
  }
  trimFiles(rt);
  return changed ? touch(rt, now) : false;
}

/** Whether prepared context for this task already lists these files (no need to discover again). */
export function contextCovers(rt: RuntimeState, files: string[]): boolean {
  const known = rt.files.filter((f) => f.why);
  return (
    known.length > 0 &&
    files.every((f) => known.some((k) => samePath(k.path, normPath(f))))
  );
}

// ------------------------------------------------------------------------ edits

/** One short phrase on what an edit call does, taken from its arguments. No model involved. */
export function editDetail(tool: string, args: any): string {
  const a = args ?? {};
  switch (tool) {
    case BuiltInToolNames.ReplaceLines:
      return Number.isFinite(a.startLine)
        ? `replace lines ${a.startLine}-${a.endLine ?? a.startLine}`
        : "replace lines";
    case BuiltInToolNames.InsertLines:
      return Number.isFinite(a.afterLine)
        ? `insert after line ${a.afterLine}`
        : "insert lines";
    case BuiltInToolNames.SingleFindAndReplace: {
      const first =
        typeof a.old_string === "string"
          ? a.old_string.split("\n")[0].trim()
          : "";
      return first ? `replace "${clip(first, 40)}"` : "find and replace";
    }
    case BuiltInToolNames.MultiEdit:
      return Array.isArray(a.edits)
        ? `${a.edits.length} replacements`
        : "several replacements";
    case BuiltInToolNames.ApplyPatch:
      return "patch";
    case BuiltInToolNames.CreateNewFile:
      return "new file";
    case BuiltInToolNames.EditExistingFile:
      return "edit";
    default:
      return tool;
  }
}

export function editStart(
  rt: RuntimeState,
  op: string,
  files: string[],
  now: number,
  tool = "",
  args?: any,
): boolean {
  if (rt.edits.some((e) => e.op === op)) return false;
  const i = activeStep(rt.plan);
  rt.edits.push({
    op,
    taskId: rt.taskId,
    files: files.map(normPath),
    decision: "pending",
    userModified: false,
    group: `${rt.taskId}#${i >= 0 ? i : "-"}`,
    step: i >= 0 && rt.plan ? clip(rt.plan[i].text, 60) : undefined,
    stepNo: i >= 0 ? i + 1 : undefined,
    tool: tool || rt.ops.find((o) => o.id === op)?.tool || "",
    detail: editDetail(
      tool || rt.ops.find((o) => o.id === op)?.tool || "",
      args,
    ),
  });
  if (rt.edits.length > MAX_EDITS)
    rt.edits.splice(0, rt.edits.length - MAX_EDITS);
  return touch(rt, now);
}

export function editDecision(
  rt: RuntimeState,
  op: string,
  decision: "accepted" | "rejected" | "failed",
  now: number,
): boolean {
  const e = rt.edits.find((x) => x.op === op);
  if (!e || e.decision !== "pending") return false;
  e.decision = decision;
  e.reported = false;
  return touch(rt, now);
}

// ----------------------------------------------------------------- edit groups

export type GroupStatus = "pending" | "applied" | "partial" | "rejected";

export interface EditGroup {
  id: string;
  stepNo?: number;
  step?: string;
  edits: RuntimeEdit[];
  status: GroupStatus;
}

/**
 * Pending while any edit awaits a decision; applied when all were accepted; rejected when none
 * was; partially applied otherwise. Rejected and failed edits count the same: not applied.
 */
export function groupStatus(edits: RuntimeEdit[]): GroupStatus {
  if (edits.some((e) => e.decision === "pending")) return "pending";
  const ok = edits.filter((e) => e.decision === "accepted").length;
  return ok === edits.length ? "applied" : ok === 0 ? "rejected" : "partial";
}

/** The task's edit groups in the order their first edit started. */
export function editGroups(rt: RuntimeState): EditGroup[] {
  const byId = new Map<string, EditGroup>();
  for (const e of rt.edits) {
    if (e.taskId !== rt.taskId) continue;
    let g = byId.get(e.group);
    if (!g) {
      g = {
        id: e.group,
        stepNo: e.stepNo,
        step: e.step,
        edits: [],
        status: "pending",
      };
      byId.set(e.group, g);
    }
    g.edits.push(e);
  }
  const out = [...byId.values()];
  for (const g of out) g.status = groupStatus(g.edits);
  return out;
}

const DECISION_LABEL: Record<RuntimeEdit["decision"], string> = {
  pending: "awaiting review",
  accepted: "accepted",
  rejected: "rejected by the user",
  failed: "failed",
};

function editLabel(e: RuntimeEdit): string {
  const names =
    e.files.map((f) => f.split("/").pop() ?? f).join(", ") || e.tool;
  return `${names} ${DECISION_LABEL[e.decision]}${e.userModified ? " (then changed by the user)" : ""}`;
}

function groupTitle(g: EditGroup): string {
  return g.stepNo
    ? `step ${g.stepNo}${g.step ? ` "${g.step}"` : ""}`
    : "this task";
}

const STATUS_TEXT: Record<GroupStatus, string> = {
  pending: "awaiting review",
  applied: "applied",
  partial: "PARTIALLY applied",
  rejected: "not applied",
};

/**
 * One-time notice for the model about a group of several edits that ended without being fully
 * applied. A group whose edits were all accepted needs none: each edit already said so.
 */
export function takeGroupNotes(rt: RuntimeState): string {
  const notes: string[] = [];
  for (const g of editGroups(rt)) {
    if (g.edits.length < 2 || g.status === "pending") continue;
    const fresh = g.edits.filter((e) => !e.reported);
    if (fresh.length === 0) continue;
    for (const e of fresh) e.reported = true;
    if (groupStatus(fresh) === "applied") continue;
    // a long request has many edits: only what is new since the last note
    const labels = [...new Set(fresh.map(editLabel))];
    notes.push(
      `Edit group for ${groupTitle(g)}: ${STATUS_TEXT[groupStatus(fresh)]}. ${labels.join("; ")}. ` +
        `Accepted edits were NOT reverted and stay in the files; do not redo them. ` +
        `Re-read the files before editing them again.`,
    );
  }
  if (notes.length > 0) rt.rev++;
  return notes.join("\n");
}

/** EDIT GROUPS lines for the state block: only groups that need attention. */
function renderEditGroups(rt: RuntimeState): string[] {
  const lines: string[] = [];
  for (const g of editGroups(rt)) {
    if (g.edits.length < 2 && g.status !== "rejected") continue;
    if (g.status === "applied") continue;
    lines.push(
      `- ${groupTitle(g)}: ${STATUS_TEXT[g.status]} — ${g.edits.map(editLabel).join("; ")}`,
    );
  }
  return lines.length > 0 ? ["EDIT GROUPS:", ...lines.slice(-4)] : [];
}

/**
 * Edits that can be reverted without destroying anyone else's work: accepted, produced by this
 * task, and not touched by the user afterwards. Informational only; nothing here reverts.
 */
export function safeToRollback(rt: RuntimeState): RuntimeEdit[] {
  return rt.edits.filter(
    (e) =>
      e.decision === "accepted" && !e.userModified && e.taskId === rt.taskId,
  );
}

// ------------------------------------------------------------------------- plan

export function setPlan(
  rt: RuntimeState,
  steps: PlanStep[],
  now: number,
): boolean {
  const next = steps.map((s) => ({ ...s }));
  if (JSON.stringify(next) === JSON.stringify(rt.plan)) return false;
  rt.plan = next;
  return touch(rt, now);
}

function activeStep(plan: PlanStep[] | undefined): number {
  if (!plan) return -1;
  const i = plan.findIndex((s) => s.status === "in_progress");
  return i >= 0 ? i : plan.findIndex((s) => s.status === "pending");
}

/** True when there is no plan, or every step is done. Skipped/blocked steps keep it open. */
export function planFinished(rt: RuntimeState): boolean {
  return !rt.plan || planProgress(rt.plan).done === rt.plan.length;
}

/**
 * A call that repeats an edit or command whose outcome is unknown (interrupted, or a background
 * process after a restart) is refused once, with a reason, so that the model checks the real state
 * first. The same call made again afterwards goes through: the model has been told and chose it.
 */
export function uncertainRepeatRefusal(
  rt: RuntimeState,
  id: string,
  tool: string,
  args: any,
): string | undefined {
  const kind = opKind(tool);
  if (kind !== "edit" && kind !== "terminal") return undefined;
  const digest = digestArgs(tool, args);
  const prior = rt.ops.find(
    (o) =>
      o.id !== id &&
      o.tool === tool &&
      o.digest === digest &&
      !o.warned &&
      (o.status === "interrupted" || o.status === "unverified"),
  );
  if (!prior) return undefined;
  prior.warned = true;
  rt.rev++;
  return kind === "terminal"
    ? `An identical ${tool} call was interrupted earlier (or left running in the background) and its outcome is unknown, so it may already have run or may still be running. Not run again. Check the current state first (files, ask the user about the process); if it is really needed, call it again.`
    : `An identical ${tool} call on this target was interrupted earlier and its outcome is unknown, so it may already be applied. Not run again. Read the target to see its current content; if the change is still needed, make it against that content.`;
}

// ------------------------------------------------------------------ turn end

/**
 * The agent stopped calling tools. The task is `completed` only when the work is finished: no
 * open plan steps, nothing still running, and the last thing that happened was not a failure.
 * A final-looking reply alone does not complete it; otherwise it is `waiting` for the user.
 */
export function settleTurn(
  rt: RuntimeState,
  now: number,
  workLeft = false,
): boolean {
  if (rt.status !== "running") return false; // interrupted/failed/waiting already say more
  const last = [...rt.ops].reverse().find((o) => o.status !== "running");
  const open =
    workLeft ||
    !planFinished(rt) ||
    rt.ops.some((o) => o.status === "running") ||
    last?.status === "failed";
  return setStatus(rt, open ? "waiting" : "completed", now);
}

// --------------------------------------------------------------------- recovery

/**
 * Called when a run stops without finishing (user cancel, reload, host restart): every running
 * operation becomes `interrupted`, a background one `unverified` (as does a background process
 * that was running when the state was saved, on restore), and a running task becomes
 * `interrupted`. A task that was waiting (for the user, or because it stopped with work left)
 * keeps waiting: the user is still who it waits for. Nothing is retried.
 */
export function markInterrupted(
  rt: RuntimeState,
  now: number,
  restored = false,
): boolean {
  let changed = false;
  for (const op of rt.ops) {
    if (op.status === "running") {
      op.status = op.background ? "unverified" : "interrupted";
      changed = true;
    } else if (restored && op.background && op.status === "ok") {
      // started in the background: after a restart nobody knows whether it still runs
      op.status = "unverified";
      changed = true;
    }
  }
  if (rt.status === "running") {
    rt.status = "interrupted";
    changed = true;
  }
  if (restored && !rt.restored && (changed || rt.status === "interrupted")) {
    rt.restored = true;
    changed = true;
  }
  return changed ? touch(rt, now) : false;
}

export interface RecoveryInfo {
  interrupted: RuntimeOp[];
  unverified: RuntimeOp[];
  lastOk?: { op: string; tool: string };
  lastError?: RuntimeError;
  progress?: { done: number; total: number };
  /** No operation with unknown outcome is left, so continuing cannot repeat a half-done action. */
  canResumeSafely: boolean;
}

export function recoveryInfo(rt: RuntimeState): RecoveryInfo {
  const interrupted = rt.ops.filter((o) => o.status === "interrupted");
  const unverified = rt.ops.filter((o) => o.status === "unverified");
  return {
    interrupted,
    unverified,
    lastOk: rt.lastOk,
    lastError: rt.lastError,
    progress: rt.plan ? planProgress(rt.plan) : undefined,
    canResumeSafely:
      unverified.length === 0 &&
      !interrupted.some((o) => o.kind !== "read" && o.kind !== "search"),
  };
}

// ------------------------------------------------------------------- rendering

const MAX_CONTEXT_FILES = 12;
const MAX_CONTEXT_OPS = 6;
const STEP_CHARS = 110;

function opLine(o: RuntimeOp): string {
  const label =
    o.status === "ok"
      ? "ok"
      : o.status === "failed"
        ? "FAILED"
        : o.status.toUpperCase();
  return `- ${label} ${o.tool}${o.digest ? ` ${o.digest}` : ""}${o.background ? " (background)" : ""}`;
}

function nextAction(rt: RuntimeState): string {
  const info = recoveryInfo(rt);
  if (
    info.unverified.length > 0 ||
    info.interrupted.some((o) => o.kind === "edit" || o.kind === "terminal")
  ) {
    return "Check what the interrupted operations actually did (re-read the files, look at the terminal) before repeating any of them.";
  }
  if (rt.status === "completed") return "Task finished; wait for the user.";
  const i = activeStep(rt.plan);
  if (i >= 0 && rt.plan)
    return `Step ${i + 1}: ${clip(rt.plan[i].text, STEP_CHARS)}`;
  if (rt.lastError) return "Resolve the last error, or ask the user.";
  return "";
}

/**
 * Compact, deterministic summary of the runtime state. It contains no timestamps, ids or counters
 * that change without the facts changing, so the same facts always give the same bytes. Returns
 * "" while there is nothing to report.
 */
export function renderRuntimeContext(rt: RuntimeState): string {
  if (!rt.taskId) return "";
  const lines: string[] = [`TASK: ${rt.request}`, `STATUS: ${rt.status}`];
  if (rt.plan && rt.plan.length > 0) {
    const steps = rt.plan.map((s) => ({
      ...s,
      text: clip(s.text, STEP_CHARS),
    }));
    lines.push(
      "PLAN (update with update_plan, do not recreate):",
      renderChecklist(steps),
    );
  }
  const GROUP_ORDER: Record<string, number> = {
    change: 0,
    related: 1,
    similar: 2,
  };
  const touched = rt.files
    .filter((f) => f.read || f.modified)
    .reverse()
    .sort((a, b) => Number(b.modified) - Number(a.modified)); // stable: edited first, then recency
  const discovered = rt.files
    .filter((f) => !f.read && !f.modified)
    .sort(
      (a, b) =>
        (GROUP_ORDER[a.group ?? ""] ?? 3) - (GROUP_ORDER[b.group ?? ""] ?? 3),
    );
  const files = [...touched, ...discovered].slice(0, MAX_CONTEXT_FILES);
  if (files.length > 0) {
    lines.push("WORKING SET:");
    for (const f of files) {
      const state = f.modified
        ? "edited"
        : f.read
          ? "read"
          : f.group === "change"
            ? "likely change, not read"
            : f.group === "related"
              ? "related, not read"
              : f.group === "similar"
                ? "similar code, not read"
                : "seen";
      const role = f.role ?? inferRole(f.path);
      const flags = [
        role !== "other" ? role : "",
        state,
        f.stale
          ? `STALE: ${clip(f.stale, 80)}; re-read before relying on it`
          : "",
      ].filter(Boolean);
      lines.push(`- ${f.path} [${flags.join("; ")}]`);
    }
  }
  lines.push(...renderEditGroups(rt));
  if (rt.ops.length > 0) {
    lines.push("RECENT OPERATIONS:");
    for (const o of rt.ops.slice(-MAX_CONTEXT_OPS)) lines.push(opLine(o));
  }
  if (rt.lastError) {
    lines.push(`LAST ERROR: ${rt.lastError.tool}: ${rt.lastError.message}`);
  }
  const next = nextAction(rt);
  if (next) lines.push(`NEXT: ${next}`);
  return lines.join("\n");
}

export const AGENT_STATE_HEADER =
  "AGENT STATE (kept by the extension; authoritative over the brief above):";

/** The runtime context as a titled block for a compaction summary, or "". */
export function agentStateBlock(rt: RuntimeState | undefined): string {
  const body = rt ? renderRuntimeContext(rt) : "";
  return body ? `${AGENT_STATE_HEADER}\n${body}` : "";
}

/** Note for the first request after a restore or an interruption. */
export function renderRecoveryNote(rt: RuntimeState): string {
  if (!rt.taskId || (rt.status !== "interrupted" && rt.status !== "failed"))
    return "";
  const info = recoveryInfo(rt);
  const lines = [
    `The previous task (${clip(rt.request, 120)}) stopped before it finished (${rt.status}).`,
  ];
  if (info.progress) {
    lines.push(`Plan progress: ${info.progress.done}/${info.progress.total}.`);
  }
  if (info.interrupted.length + info.unverified.length > 0) {
    lines.push(
      "Operations whose outcome is unknown (do not assume they ran or failed):",
      ...[...info.interrupted, ...info.unverified].map(opLine),
    );
  }
  if (info.lastOk) lines.push(`Last confirmed success: ${info.lastOk.tool}.`);
  if (info.lastError)
    lines.push(`Last error: ${info.lastError.tool}: ${info.lastError.message}`);
  lines.push(
    info.canResumeSafely
      ? "Continue from the plan if the user asks you to."
      : "Verify the current state of the affected files or processes first, then continue if the user asks you to.",
  );
  return lines.join("\n");
}
