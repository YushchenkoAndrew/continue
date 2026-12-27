/**
 * Undo recorded operations without losing anything done since.
 *
 * The plan is made against the files as they are now: the operations are undone newest first in
 * memory, a block of an operation only where it is still found unambiguously. What cannot be
 * undone is reported as a conflict and left alone. The result is then shown and applied as one
 * transaction, and recorded as new operations next to the ones it undid.
 */
import { EditHistory } from "../proposal/history";
import {
  applyTransaction,
  FileOperation,
  FilePreview,
  TransactionResult,
  WorkspacePort,
} from "../proposal/transaction";

import { hashText, invertHunks, lineChanges } from "./hunks";
import type { TaskJournal } from "./store";
import type {
  OperationRecord,
  RevertReport,
  TaskDetail,
  TaskRef,
} from "./types";

export interface RevertStep {
  op: OperationRecord;
  /** undefined: no file */
  before?: string;
  after?: string;
  /** undoing a rename: where the file goes back to */
  to?: string;
  from?: string;
}

export interface RevertPlan {
  operations: FileOperation[];
  steps: RevertStep[];
  conflicts: { op: OperationRecord; reason: string }[];
  /** files that had no unsaved changes before the revert */
  clean: string[];
}

const WHY = {
  "original-changed": "the changed lines were edited afterwards",
  "ambiguous-anchor": "the changed lines now occur more than once",
  overlap: "the recorded blocks overlap in the file as it is now",
};

/** Applied AI operations of the task, newest first; bookkeeping only when asked for by id. */
export function revertable(
  task: TaskDetail,
  opIds?: string[],
): OperationRecord[] {
  return task.ops
    .filter(
      (op) =>
        op.status === "applied" &&
        !op.revertOf &&
        (opIds ? opIds.includes(op.id) : !op.internal),
    )
    .reverse();
}

export async function planRevert(
  ops: OperationRecord[],
  port: Pick<WorkspacePort, "read">,
): Promise<RevertPlan> {
  const files = new Map<
    string,
    { original?: string; working?: string; dirty: boolean }
  >();
  const file = async (uri: string) => {
    let f = files.get(uri);
    if (!f) {
      const now = await port.read(uri);
      f = { original: now?.text, working: now?.text, dirty: !!now?.dirty };
      files.set(uri, f);
    }
    return f;
  };

  const steps: RevertStep[] = [];
  const conflicts: RevertPlan["conflicts"] = [];
  for (const op of ops) {
    const conflict = (reason: string) => conflicts.push({ op, reason });
    const notStored =
      op.notStored === "sensitive"
        ? "the contents of this file are never stored in the history"
        : "the change was too large to be stored";

    if (op.type === "rename") {
      const from = await file(op.toUri!);
      const to = await file(op.uri);
      if (from.working === undefined) {
        conflict("the renamed file is no longer there");
      } else if (to.working !== undefined) {
        conflict("a file exists at the old path again");
      } else {
        steps.push({
          op,
          from: op.toUri,
          to: op.uri,
          before: from.working,
          after: from.working,
        });
        to.working = from.working;
        from.working = undefined;
      }
      continue;
    }

    const f = await file(op.uri);
    const now = f.working;
    if (op.type === "create") {
      if (now === undefined) {
        steps.push({ op }); // already gone: nothing left to undo
      } else if (hashText(now) !== op.afterHash) {
        conflict("the file was changed after it was created");
      } else {
        steps.push({ op, before: now });
        f.working = undefined;
      }
    } else if (op.type === "delete") {
      if (now !== undefined) conflict("a file exists at that path again");
      else if (op.deleted === undefined) conflict(notStored);
      else {
        steps.push({ op, after: op.deleted });
        f.working = op.deleted;
      }
    } else if (now === undefined) {
      conflict(
        "the file is no longer there (deleted, or renamed outside VS Code)",
      );
    } else if (op.notStored) {
      conflict(notStored);
    } else if (op.hunks.length === 0) {
      conflict("no part of this change can be told apart from your own edits");
    } else {
      const r = invertHunks(now, op.hunks, hashText(now) === op.afterHash);
      if (!r.ok) conflict(WHY[r.reason]);
      else {
        steps.push({ op, before: now, after: r.text });
        f.working = r.text;
      }
    }
  }

  const operations: FileOperation[] = [];
  const renamed = new Set<string>();
  // a plain move back stays a rename when nothing else happens to either path
  for (const step of steps) {
    if (!step.from || !step.to) continue;
    const touched = steps.filter(
      (s) => s !== step && [step.from, step.to].includes(s.op.uri),
    );
    if (touched.length === 0) {
      operations.push({
        type: "rename",
        uri: step.from,
        to: step.to,
        base: step.before!,
      });
      renamed.add(step.from).add(step.to);
    }
  }
  const clean: string[] = [];
  for (const [uri, f] of files) {
    if (!f.dirty) clean.push(uri);
    if (renamed.has(uri) || f.original === f.working) continue;
    if (f.original === undefined) {
      operations.push({ type: "create", uri, content: f.working! });
    } else if (f.working === undefined) {
      operations.push({ type: "delete", uri, base: f.original });
    } else {
      operations.push({
        type: "modify",
        uri,
        base: f.original,
        changes: lineChanges(f.original, f.working),
      });
    }
  }
  return { operations, steps, conflicts, clean };
}

export interface RevertDeps {
  journal: TaskJournal;
  port: WorkspacePort;
  history: EditHistory;
  /** Show the changes and the conflicts, and ask. Nothing has been touched yet. */
  confirm: (files: FilePreview[], plan: RevertPlan) => Promise<boolean>;
}

export async function revertOperations(
  deps: RevertDeps,
  taskId: string,
  opIds?: string[],
): Promise<RevertReport & { applied?: TransactionResult; plan?: RevertPlan }> {
  const report: RevertReport = {
    status: "nothing",
    reverted: [],
    conflicts: [],
    damaged: [],
    message: "There is nothing to revert.",
  };
  const task = deps.journal.get(taskId);
  if (!task) return { ...report, message: "That task is not in the history." };
  const ops = revertable(task, opIds);
  if (ops.length === 0) return report;

  const plan = await planRevert(ops, deps.port);
  const ref: TaskRef = {
    id: task.id,
    description: task.description,
    source: task.source,
    sessionId: task.sessionId,
  };
  let result: TransactionResult | undefined;
  if (plan.operations.length > 0) {
    result = await applyTransaction(deps.port, plan.operations, {
      history: deps.history,
      description: `Revert: ${task.description}`,
      confirm: (files) => deps.confirm(files, plan),
    });
    if (result.status === "cancelled") {
      return {
        ...report,
        status: "cancelled",
        message: "Revert cancelled; nothing was changed.",
      };
    }
  }

  const conflicts = [...plan.conflicts];
  let steps = plan.steps;
  if (result?.status === "conflict") {
    const reason =
      result.reason === "review-pending"
        ? "a change in this file is waiting to be accepted or rejected"
        : result.reason === "unsaved-changes"
          ? "the file has unsaved changes"
          : `the file changed while the revert was prepared (${result.reason})`;
    conflicts.push(...steps.map(({ op }) => ({ op, reason })));
    steps = [];
  } else if (result?.status === "failed") {
    report.damaged = result.damaged;
    conflicts.push(
      ...steps.map(({ op }) => ({
        op,
        reason: "the editor did not apply the changes",
      })),
    );
    steps = [];
  }

  const pairs: { opId: string; by: string }[] = [];
  for (const step of steps) {
    const { op } = step;
    const record = deps.journal.record(ref, [], {
      type:
        op.type === "create"
          ? "delete"
          : op.type === "delete"
            ? "create"
            : op.type,
      uri: step.from ?? op.uri,
      toUri: step.to,
      status: "applied",
      description: `Revert: ${op.description}`,
      before: step.before ?? "",
      after: step.after ?? "",
      internal: op.internal,
      revertOf: op.id,
    });
    pairs.push({ opId: op.id, by: record.id });
    report.reverted.push({ opId: op.id, path: op.path });
  }
  deps.journal.markReverted(task.id, pairs);
  for (const { op, reason } of conflicts) {
    deps.journal.record(ref, [], {
      type: op.type,
      uri: op.uri,
      toUri: op.toUri,
      status: "conflicted",
      description: `Revert: ${op.description}`,
      note: reason,
      internal: op.internal,
      revertOf: op.id,
    });
    report.conflicts.push({ opId: op.id, path: op.path, reason });
  }

  const done = report.reverted.length;
  const left = report.conflicts.length;
  report.status = done && left ? "partial" : done ? "reverted" : "conflict";
  report.message =
    (done ? `Reverted ${done} change${done === 1 ? "" : "s"}.` : "") +
    (left
      ? ` ${left} could not be reverted and ${left === 1 ? "was" : "were"} left as ${left === 1 ? "it is" : "they are"}.`
      : "") +
    (report.damaged.length ? ` Check: ${report.damaged.join(", ")}.` : "");
  report.message = report.message.trim();
  return { ...report, applied: result, plan };
}
