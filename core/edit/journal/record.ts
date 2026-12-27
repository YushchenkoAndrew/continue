/** Writes the outcome of a transaction into the task history, whatever that outcome was. */
import {
  AppliedFile,
  FileOperation,
  TransactionResult,
} from "../proposal/transaction";

import type { NewOperation, TaskJournal } from "./store";
import type { OperationRecord, TaskRef } from "./types";

export interface RecordMeta {
  description: string;
  toolCallId?: string;
  tool?: string;
  internal?: boolean;
}

/** The text a proposed (not applied) operation would have produced. */
function proposed(op: FileOperation): { before: string; after: string } {
  switch (op.type) {
    case "create":
      return { before: "", after: op.content };
    case "delete":
      return { before: op.base, after: "" };
    case "rename":
      return { before: op.base, after: op.base };
    case "modify": {
      let after = op.base;
      for (const c of [...op.changes].sort((a, b) => b.start - a.start)) {
        after = after.slice(0, c.start) + c.replacement + after.slice(c.end);
      }
      return { before: op.base, after };
    }
  }
}

const appliedFile = (f: AppliedFile): NewOperation => ({
  type: f.type,
  uri: f.uri,
  toUri: f.to,
  status: "applied",
  before: f.before,
  after: f.after,
});

export function recordTransaction(
  journal: TaskJournal,
  task: TaskRef,
  workspaces: string[],
  operations: FileOperation[],
  result: TransactionResult,
  meta: RecordMeta,
): OperationRecord[] {
  let records: NewOperation[];
  if (result.status === "applied") {
    records = result.files.map(appliedFile);
  } else if (result.status === "noop") {
    records = [];
  } else {
    records = operations.map((op): NewOperation => {
      const status =
        result.status === "cancelled"
          ? "rejected"
          : result.status === "conflict"
            ? "conflicted"
            : "failed";
      const note =
        result.status === "conflict"
          ? result.uri === op.uri
            ? result.reason
            : "not applied: another file of the same change conflicted"
          : result.status === "failed" && result.damaged.includes(op.uri)
            ? "partly applied and could not be put back; check the file"
            : undefined;
      return {
        type: op.type,
        uri: op.uri,
        toUri: op.type === "rename" ? op.to : undefined,
        status,
        note,
        ...proposed(op),
      };
    });
  }
  return records.map((r) =>
    journal.record(task, workspaces, { ...meta, ...r }),
  );
}
