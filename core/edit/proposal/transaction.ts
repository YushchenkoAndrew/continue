/**
 * Changes to several files (or the creation, deletion or rename of one) as a single
 * all-or-nothing step.
 *
 *   1. read every target and check every change against it; any problem stops the whole thing
 *   2. show all of it and ask; nothing has been changed yet
 *   3. check everything again, because files may have changed while the question was open
 *   4. send all changes to the editor in one edit
 *   5. check the result; if the editor applied only part of it, put that part back
 *   6. only then record it in the history
 */
import { historyChanges } from "./engine";
import { EditHistory } from "./history";
import { withFileLocks } from "./locks";
import {
  ChangeSpec,
  ConflictReason,
  ResolvedChange,
  applyResolved,
  createProposal,
  inverseChanges,
  resolveProposal,
} from "./proposal";

export type FileOperation =
  | {
      type: "modify";
      uri: string;
      /** the text the changes were computed on */
      base: string;
      changes: ChangeSpec[];
    }
  | { type: "create"; uri: string; content: string }
  | { type: "delete"; uri: string; base: string }
  /** `uri` is the source, `to` the destination, which must not exist */
  | { type: "rename"; uri: string; to: string; base: string };

export type PreparedEdit =
  | { type: "modify"; uri: string; changes: ResolvedChange[] }
  | { type: "create"; uri: string; content: string }
  | { type: "delete"; uri: string }
  | { type: "rename"; uri: string; to: string };

export interface WorkspacePort {
  /** The current text (of the open buffer, if any), or undefined when there is no such file. */
  read(uri: string): Promise<{ text: string; dirty: boolean } | undefined>;
  isWritable(uri: string): boolean;
  /** All edits as one. False, or a throw, when the editor did not apply all of it. */
  apply(edits: PreparedEdit[]): Promise<boolean>;
  /** A change to this file is waiting to be accepted or rejected: do not edit under it. */
  isBusy?(uri: string): boolean;
  /** The first of these files that was edited since `read` returned it. */
  changedSinceRead?(uris: string[]): string | undefined;
  /** Write an edited file to disk, where applying only changes the editor's buffer. */
  save?(uri: string): Promise<boolean | void>;
}

export interface FilePreview {
  uri: string;
  /** destination of a rename */
  to?: string;
  type: FileOperation["type"];
  before: string;
  after: string;
}

export type BlockReason =
  | ConflictReason
  | "missing"
  | "already-exists"
  | "unsaved-changes"
  | "read-only"
  | "review-pending"
  | "listed-twice";

export interface AppliedFile {
  uri: string;
  /** destination of a rename */
  to?: string;
  type: FileOperation["type"];
  entryId: string;
  before: string;
  after: string;
  changes: ResolvedChange[];
}

export type TransactionResult =
  | { status: "applied"; group: string; files: AppliedFile[] }
  | { status: "cancelled" }
  | { status: "noop" }
  | {
      status: "conflict";
      uri: string;
      reason: BlockReason;
      stage: "before-preview" | "after-preview";
    }
  | {
      status: "failed";
      /** files that could not be put back as they were; empty means nothing is changed */
      damaged: string[];
    };

interface Prepared {
  edit: PreparedEdit;
  preview: FilePreview;
}

const sameText = (a: string, b: string) =>
  a.replace(/\r\n/g, "\n") === b.replace(/\r\n/g, "\n");

/**
 * The smallest single change (whole lines) that turns `base` into `content`, for tools that
 * produce the new text of a file. Text before and after it may be edited meanwhile without
 * losing the change.
 */
export function changedRegion(base: string, content: string): ChangeSpec[] {
  if (base === content) return [];
  const max = Math.min(base.length, content.length);
  let start = 0;
  while (start < max && base[start] === content[start]) start++;
  let end = 0;
  while (
    end < max - start &&
    base[base.length - 1 - end] === content[content.length - 1 - end]
  ) {
    end++;
  }
  // widen to whole lines, so that the text around the change identifies the place
  const from = base.lastIndexOf("\n", start - 1) + 1;
  const newline = base.indexOf("\n", base.length - end);
  const to = newline === -1 ? base.length : newline + 1;
  return [
    {
      start: from,
      end: to,
      replacement: content.slice(from, content.length - (base.length - to)),
    },
  ];
}

const targets = (op: FileOperation) =>
  op.type === "rename" ? [op.uri, op.to] : [op.uri];

async function prepare(
  port: WorkspacePort,
  operations: FileOperation[],
): Promise<Prepared[] | { uri: string; reason: BlockReason }> {
  const out: Prepared[] = [];
  const seen = new Set<string>();
  for (const op of operations) {
    const block = (reason: BlockReason) => ({ uri: op.uri, reason });
    for (const uri of targets(op)) {
      if (seen.has(uri)) return block("listed-twice");
      seen.add(uri);
      if (!port.isWritable(uri)) return block("read-only");
      if (port.isBusy?.(uri)) return block("review-pending");
    }
    const current = await port.read(op.uri);
    if (op.type === "create") {
      if (current) return block("already-exists");
      out.push({
        edit: { type: "create", uri: op.uri, content: op.content },
        preview: {
          uri: op.uri,
          type: "create",
          before: "",
          after: op.content,
        },
      });
      continue;
    }
    if (!current) return block("missing");
    if (op.type === "delete") {
      if (current.dirty) return block("unsaved-changes");
      if (!sameText(current.text, op.base)) return block("original-changed");
      out.push({
        edit: { type: "delete", uri: op.uri },
        preview: {
          uri: op.uri,
          type: "delete",
          before: current.text,
          after: "",
        },
      });
      continue;
    }
    if (op.type === "rename") {
      if (current.dirty) return block("unsaved-changes");
      if (!sameText(current.text, op.base)) return block("original-changed");
      if (await port.read(op.to)) return block("already-exists");
      out.push({
        edit: { type: "rename", uri: op.uri, to: op.to },
        preview: {
          uri: op.uri,
          to: op.to,
          type: "rename",
          before: current.text,
          after: current.text,
        },
      });
      continue;
    }
    const proposal = createProposal(op.base, {
      uri: op.uri,
      version: 0,
      kind: "patch",
      changes: op.changes,
    });
    const res = resolveProposal(proposal, current.text, 0, { uri: op.uri });
    if (res.status === "conflict") return block(res.reason);
    if (res.status === "noop") continue; // this file is already as wanted
    out.push({
      edit: { type: "modify", uri: op.uri, changes: res.changes },
      preview: {
        uri: op.uri,
        type: "modify",
        before: current.text,
        after: applyResolved(current.text, res.changes),
      },
    });
  }
  return out;
}

/** After a refused edit: undo whatever part of it happened. Returns the files it could not. */
/** Whether `text` still holds the originals of these changes and none of the replacements. */
function stillApplies(
  before: string,
  changes: ResolvedChange[],
  text: string,
): boolean {
  const proposal = createProposal(before, {
    uri: "",
    version: 0,
    kind: "patch",
    changes,
  });
  return resolveProposal(proposal, text, 0).status === "ready";
}

async function rollBack(
  port: WorkspacePort,
  prepared: Prepared[],
): Promise<string[]> {
  const undo: PreparedEdit[] = [];
  const damaged: string[] = [];
  for (const { edit, preview } of prepared) {
    const now = await port.read(edit.uri).catch(() => undefined);
    if (edit.type === "create") {
      if (!now) continue;
      if (sameText(now.text, edit.content) || now.text === "") {
        undo.push({ type: "delete", uri: edit.uri });
      } else damaged.push(edit.uri);
    } else if (edit.type === "delete") {
      if (!now) {
        undo.push({ type: "create", uri: edit.uri, content: preview.before });
      }
    } else if (edit.type === "rename") {
      const moved = await port.read(edit.to).catch(() => undefined);
      if (!now && moved) {
        undo.push({ type: "rename", uri: edit.to, to: edit.uri });
      } else if (!now) {
        damaged.push(edit.uri);
      }
    } else if (!now) {
      damaged.push(edit.uri);
    } else if (now.text !== preview.before) {
      if (now.text !== preview.after) {
        // changed by someone else meanwhile: ours to repair only if our change is in it
        if (!stillApplies(preview.before, edit.changes, now.text)) {
          damaged.push(edit.uri);
        }
        continue;
      }
      undo.push({
        type: "modify",
        uri: edit.uri,
        changes: inverseChanges(preview.before, edit.changes).map((c, i) => ({
          ...c,
          id: `r${i}`,
          moved: false,
        })),
      });
    }
  }
  if (undo.length === 0) return damaged;
  const restored = await port.apply(undo).catch(() => false);
  return restored ? damaged : [...damaged, ...undo.map((u) => u.uri)];
}

export async function applyTransaction(
  port: WorkspacePort,
  operations: FileOperation[],
  deps: {
    history: EditHistory;
    description: string;
    /** Show everything and ask. Absent: apply without asking. */
    confirm?: (files: FilePreview[]) => Promise<boolean>;
  },
): Promise<TransactionResult> {
  const uris = operations.flatMap(targets);

  // Asking happens outside the lock: a question left open must not hold up other edits.
  if (deps.confirm) {
    const prepared = await prepare(port, operations);
    if (!Array.isArray(prepared)) {
      return { status: "conflict", ...prepared, stage: "before-preview" };
    }
    if (prepared.length === 0) return { status: "noop" };
    if (!(await deps.confirm(prepared.map((p) => p.preview)))) {
      return { status: "cancelled" };
    }
  }
  const stage = deps.confirm ? "after-preview" : "before-preview";
  return withFileLocks(uris, () => commit(port, operations, deps, stage));
}

/** Check against the files as they are now, apply, verify, record. Runs under the file locks. */
async function commit(
  port: WorkspacePort,
  operations: FileOperation[],
  deps: { history: EditHistory; description: string },
  stage: "before-preview" | "after-preview",
): Promise<TransactionResult> {
  const prepared = await prepare(port, operations);
  if (!Array.isArray(prepared)) {
    return { status: "conflict", ...prepared, stage };
  }
  if (prepared.length === 0) return { status: "noop" };

  // Reading the later files took time; the user may have typed into an earlier one.
  const stale = port.changedSinceRead?.(prepared.map((p) => p.edit.uri));
  if (stale !== undefined) {
    return {
      status: "conflict",
      uri: stale,
      reason: "original-changed",
      stage,
    };
  }

  const ok = await port
    .apply(prepared.map((p) => p.edit))
    .catch(() => false as const);

  const after = new Map<string, string | undefined>();
  let missed = false;
  for (const { edit, preview } of prepared) {
    const now = await port.read(edit.uri);
    after.set(edit.uri, now?.text);
    if (edit.type === "create") missed ||= !now;
    else if (edit.type === "delete") missed ||= !!now;
    else if (edit.type === "rename") {
      const moved = await port.read(edit.to);
      after.set(edit.uri, moved?.text);
      missed ||= !!now || !moved;
    } else missed ||= !now || now.text === preview.before;
  }
  if (!ok || missed) {
    // the editor also refuses when a file was reloaded or edited under it
    const changed = prepared.find(
      ({ edit, preview }) =>
        edit.type === "modify" &&
        after.get(edit.uri) !== preview.before &&
        after.get(edit.uri) !== preview.after,
    );
    const damaged = await rollBack(port, prepared);
    return changed && damaged.length === 0
      ? {
          status: "conflict",
          uri: changed.edit.uri,
          reason: "original-changed",
          stage,
        }
      : { status: "failed", damaged };
  }

  const group = `tx-${Date.now().toString(36)}`;
  const files = prepared.map(({ edit, preview }, i): AppliedFile => {
    const text = after.get(edit.uri) ?? "";
    const changes = edit.type === "modify" ? edit.changes : [];
    const entry = deps.history.add({
      id: `${group}-${i}`,
      uri: edit.uri,
      kind: "patch",
      group,
      description:
        edit.type === "modify"
          ? deps.description
          : `${deps.description}: ${edit.type} file`,
      status: "applied",
      note:
        edit.type === "modify"
          ? undefined
          : "file-level change: not revertable from the history",
      changes:
        edit.type === "modify"
          ? historyChanges(preview.before, text, changes)
          : [],
    });
    return {
      uri: edit.uri,
      to: preview.to,
      type: edit.type,
      entryId: entry.id,
      before: preview.before,
      after: text,
      changes,
    };
  });
  return { status: "applied", group, files };
}
