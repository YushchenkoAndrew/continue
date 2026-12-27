import type {
  OperationRecord,
  TaskStatus,
  TaskSummary,
} from "core/edit/journal/types";

export const TASK_STATUS: Record<TaskStatus, string> = {
  open: "In progress",
  completed: "Completed",
  problems: "Has problems",
  cancelled: "Cancelled",
  rejected: "Rejected",
  "partly-reverted": "Partly reverted",
  reverted: "Reverted",
};

export const STATUS_COLOR: Record<TaskStatus, string> = {
  open: "text-description",
  completed: "text-success",
  problems: "text-error",
  cancelled: "text-warning",
  rejected: "text-warning",
  "partly-reverted": "text-warning",
  reverted: "text-description",
};

/** "Proposed" whenever nothing reached the file. */
export function operationLabel(op: OperationRecord): string {
  if (op.revertOf) {
    return op.status === "applied"
      ? "Revert applied"
      : `Revert not applied (${op.status})`;
  }
  switch (op.status) {
    case "applied":
      return "Applied";
    case "reverted":
      return "Reverted";
    case "rejected":
      return "Proposed, rejected";
    case "failed":
      return "Proposed, failed";
    case "conflicted":
      return "Proposed, conflicted";
  }
}

export function canRevert(op: OperationRecord): boolean {
  return op.status === "applied" && !op.revertOf && !op.internal;
}

/** Why nothing was written, for the reason codes a conflict is recorded with. */
const REASONS: Record<string, string> = {
  "original-changed": "the code to change had been edited",
  "ambiguous-anchor": "the place to change could not be told for certain",
  overlap: "two changes touched the same text",
  "different-document": "it was meant for another file",
  missing: "the file no longer existed",
  "already-exists": "a file was already there",
  "unsaved-changes": "the file had unsaved changes",
  "read-only": "the file is read-only",
  "review-pending": "another diff in the file was waiting for a decision",
  "listed-twice": "the same file was listed twice",
  "read-truncated": "the file is too large to have been read completely",
};

export function noteText(note: string): string {
  return REASONS[note] ?? note;
}

/** "+3 −1": lines added and removed, when they were recorded. */
export function lineCounts(op: OperationRecord): string {
  if (!op.hunks.length) return "";
  const sum = (side: "before" | "after") =>
    op.hunks.reduce((n, h) => n + h[side].length, 0);
  return `+${sum("after")} −${sum("before")}`;
}

export function count(n: number, what: string): string {
  return `${n} ${what}${n === 1 ? "" : "s"}`;
}

export function counts(task: TaskSummary): string {
  return `${count(task.files.length, "file")} changed, ${count(task.operations, "operation")}`;
}

export function ago(time: number, now: number = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - time) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${count(hours, "hour")} ago`;
  return `${count(Math.round(hours / 24), "day")} ago`;
}

export function folderName(uri: string): string {
  const name = uri.replace(/\/+$/, "").split("/").pop() ?? uri;
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}
