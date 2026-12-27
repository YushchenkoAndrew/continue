/**
 * What the task history keeps about the changes AI actions made.
 *
 * Only the changed lines and a few lines around them are stored, never whole files (a deleted
 * file is the exception: without its text there is nothing to restore). Types only: the GUI
 * imports this module too.
 */

export type TaskSource = "agent" | "chat" | "edit-mode" | "command";

/** Sent along with anything that may change a file, so the change can be attributed. */
export interface TaskRef {
  id: string;
  description: string;
  sessionId?: string;
  source: TaskSource;
}

export type OperationType = "modify" | "create" | "delete" | "rename";

export type OperationStatus =
  "applied" | "rejected" | "failed" | "conflicted" | "reverted";

/** One changed block of lines. Lines are split on "\n" only, so "\r" stays part of a line. */
export interface Hunk {
  /** 0-based line where `after` starts in the text after the change */
  line: number;
  /** 0-based line where `before` started in the text before it */
  oldLine: number;
  before: string[];
  after: string[];
  /** unchanged lines next to the block, used to find it again */
  ctxBefore: string[];
  ctxAfter: string[];
}

export interface OperationRecord {
  id: string;
  type: OperationType;
  uri: string;
  /** destination of a rename */
  toUri?: string;
  /** path relative to its workspace folder, for display */
  path: string;
  status: OperationStatus;
  description: string;
  time: number;
  toolCallId?: string;
  tool?: string;
  note?: string;
  beforeHash?: string;
  afterHash?: string;
  /** what was applied; for rejected and conflicted operations, what was proposed */
  hunks: Hunk[];
  /** text of a deleted file */
  deleted?: string;
  /** why there are no hunks although the file changed */
  notStored?: "too-large" | "sensitive";
  /** part of the change could not be told apart from the user's own typing */
  partial?: boolean;
  /** agent bookkeeping (plan, memory): not counted, not part of "revert task" */
  internal?: boolean;
  /** this operation undid (or tried to undo) that one */
  revertOf?: string;
  revertedBy?: string;
  revertedAt?: number;
}

export interface TaskSummary {
  v: 1;
  id: string;
  description: string;
  source: TaskSource;
  sessionId?: string;
  /** workspace folder URIs that were open */
  workspaces: string[];
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
  outcome?: "completed" | "cancelled" | "failed";
  /** display paths of files that have at least one applied or reverted change */
  files: string[];
  /** operations of the AI, not counting reverts and bookkeeping */
  operations: number;
  counts: Record<OperationStatus, number>;
  /** things that happened which the history cannot track */
  notes: string[];
}

export interface TaskDetail extends TaskSummary {
  ops: OperationRecord[];
}

export type TaskStatus =
  | "open"
  | "completed"
  | "problems"
  | "cancelled"
  | "rejected"
  | "partly-reverted"
  | "reverted";

/** A task with a failed or conflicted edit is never shown as completed. */
export function taskStatus(t: TaskSummary): TaskStatus {
  const { applied, reverted, failed, conflicted, rejected } = t.counts;
  if (reverted > 0) return applied > 0 ? "partly-reverted" : "reverted";
  if (failed + conflicted > 0 || t.outcome === "failed") return "problems";
  if (applied === 0 && rejected > 0) return "rejected";
  if (t.outcome === "cancelled") return "cancelled";
  // outside agent mode every edit is complete in itself: there is no turn to wait for
  return t.finishedAt || t.source !== "agent" ? "completed" : "open";
}

export interface RevertReport {
  /** "cancelled": the user said no to the preview; nothing was touched */
  status: "reverted" | "partial" | "conflict" | "cancelled" | "nothing";
  reverted: { opId: string; path: string }[];
  conflicts: { opId: string; path: string; reason: string }[];
  /** files the editor could not put back after a failed apply */
  damaged: string[];
  message: string;
}

/** An edit a tool asked for that changed nothing (rejected or failed). */
export interface Attempt {
  toolCallId: string;
  tool: string;
  files: string[];
  status: "rejected" | "failed";
  note?: string;
}
