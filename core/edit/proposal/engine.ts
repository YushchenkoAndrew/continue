/**
 * Applying an edit proposal to a document, with the checks that make it safe, and recording it.
 *
 * The editor is reached through a small port (`DocumentPort`) so that all of this can be tested
 * against a fake document, including the awkward cases: the user (or a formatter) edits the
 * document while a preview is open, the edit is applied twice, a revert meets changed code.
 *
 * Order of events:
 *   1. resolve the proposal against the text as it is now (stale-edit protection)
 *   2. optionally show the result and ask; nothing has been changed yet
 *   3. if the document changed while asking, resolve again (a conflict is reported, not applied)
 *   4. apply all changes in one atomic edit (one undo step)
 *   5. check that the document is what was expected, and record the edit in the history
 */

import { EditHistory, HistoryChange, clip } from "./history";
import {
  ANCHOR_LENGTH,
  ConflictReason,
  EditProposal,
  ResolvedChange,
  applyResolved,
  createProposal,
  inverseChanges,
  resolveProposal,
} from "./proposal";
import { lineOfOffset, lineStarts } from "./text";

export interface DocumentPort {
  uri: string;
  text(): string;
  version(): number;
  /** false for read-only or closed documents */
  isWritable(): boolean;
  /** One atomic edit with one undo step. false when the editor refused it. */
  apply(changes: ResolvedChange[]): Promise<boolean>;
}

export interface PreviewInfo {
  before: string;
  after: string;
  changes: ResolvedChange[];
  reanchored: boolean;
}

export interface EngineDeps {
  history: EditHistory;
  /** Show the result and ask. Absent: apply without asking. */
  confirm?: (preview: PreviewInfo) => Promise<boolean>;
}

export type ApplyResult =
  | {
      status: "applied";
      entryId: string;
      reanchored: boolean;
      /** the document was exactly as expected after the edit (no one else edited at the same time) */
      verified: boolean;
      /** text of the document after the edit */
      /** the document as it was when the changes were applied */
      before: string;
      after: string;
      changes: ResolvedChange[];
    }
  | { status: "cancelled" }
  | { status: "noop"; why: "no-op" | "already-present" }
  | {
      status: "conflict";
      reason: ConflictReason;
      stage: "before-preview" | "after-preview";
    }
  | { status: "failed"; why: "read-only" | "editor-refused" };

/** What the history keeps about changes that turned `textBefore` into `afterText`. */
export function historyChanges(
  textBefore: string,
  afterText: string,
  resolved: ResolvedChange[],
): HistoryChange[] {
  const starts = lineStarts(afterText);
  let shift = 0;
  const changes: HistoryChange[] = [];
  for (const c of [...resolved].sort((a, b) => a.start - b.start)) {
    const offset = c.start + shift;
    const before = clip(textBefore.slice(c.start, c.end));
    const after = clip(c.replacement);
    changes.push({
      line: lineOfOffset(starts, Math.min(offset, afterText.length)),
      offset,
      ctxBefore: afterText.slice(Math.max(0, offset - ANCHOR_LENGTH), offset),
      ctxAfter: afterText.slice(
        offset + c.replacement.length,
        offset + c.replacement.length + ANCHOR_LENGTH,
      ),
      before: before.text,
      after: after.text,
      truncated: before.truncated || after.truncated || undefined,
    });
    shift += c.replacement.length - (c.end - c.start);
  }
  return changes;
}

export async function applyProposal(
  port: DocumentPort,
  proposal: EditProposal,
  deps: EngineDeps,
): Promise<ApplyResult> {
  const record = (status: "rejected" | "conflict", note: string) =>
    deps.history.add({
      id: `${proposal.id}-${status}`,
      uri: proposal.uri,
      kind: proposal.kind,
      group: proposal.group,
      description: proposal.description,
      status,
      note,
      changes: proposal.changes.map((c) => ({
        line: 0,
        offset: c.start,
        ctxBefore: c.before,
        ctxAfter: c.after,
        before: clip(c.original).text,
        after: clip(c.replacement).text,
      })),
    });

  if (!port.isWritable()) return { status: "failed", why: "read-only" };

  let text = port.text();
  let version = port.version();
  let res = resolveProposal(proposal, text, version, { uri: port.uri });
  if (res.status === "noop") return { status: "noop", why: res.why };
  if (res.status === "conflict") {
    record("conflict", res.reason);
    return { status: "conflict", reason: res.reason, stage: "before-preview" };
  }

  if (deps.confirm) {
    const ok = await deps.confirm({
      before: text,
      after: applyResolved(text, res.changes),
      changes: res.changes,
      reanchored: res.reanchored,
    });
    if (!ok) {
      record("rejected", "not applied");
      return { status: "cancelled" };
    }
    // The document may have been edited while the preview was open.
    if (port.version() !== version || port.text() !== text) {
      text = port.text();
      version = port.version();
      res = resolveProposal(proposal, text, version, { uri: port.uri });
      if (res.status === "noop") return { status: "noop", why: res.why };
      if (res.status === "conflict") {
        record("conflict", res.reason);
        return {
          status: "conflict",
          reason: res.reason,
          stage: "after-preview",
        };
      }
    }
  }

  const expected = applyResolved(text, res.changes);
  if (!(await port.apply(res.changes))) {
    return { status: "failed", why: "editor-refused" };
  }
  // Only when nothing else touched the document in between can the result be compared exactly.
  const verified = port.version() === version + 1 && port.text() === expected;

  const afterText = port.text();
  const changes = historyChanges(text, afterText, res.changes);
  const entry = deps.history.add({
    id: proposal.id,
    uri: proposal.uri,
    kind: proposal.kind,
    group: proposal.group,
    description: proposal.description,
    status: "applied",
    changes,
  });
  return {
    status: "applied",
    entryId: entry.id,
    reanchored: res.reanchored,
    verified,
    before: text,
    after: afterText,
    changes: res.changes,
  };
}

/**
 * Revert an applied history entry: put the old text back where the new text is now, if it is
 * still there exactly once. Edits made after it elsewhere in the file do not matter; edits to the
 * changed text itself make this a conflict, and nothing is touched.
 */
export async function revertEntry(
  port: DocumentPort,
  entryId: string,
  deps: EngineDeps,
): Promise<ApplyResult | { status: "not-revertable"; why: string }> {
  const entry = deps.history.get(entryId);
  if (!entry) return { status: "not-revertable", why: "no such history entry" };
  if (entry.status !== "applied") {
    return {
      status: "not-revertable",
      why: `the edit was ${entry.status}, not applied`,
    };
  }
  if (entry.uri !== port.uri)
    return { status: "not-revertable", why: "it belongs to another file" };
  if (
    entry.changes.some(
      (c) => c.before.length >= 20_000 || c.after.length >= 20_000,
    )
  ) {
    return {
      status: "not-revertable",
      why: "the edit was too large to keep a copy of",
    };
  }
  const base = port.text();
  // A proposal whose "original" is the text the edit produced and whose replacement is the old text.
  const proposal = createProposal(base, {
    uri: entry.uri,
    version: port.version(),
    kind: "multi",
    group: entry.group,
    description: `Revert: ${entry.description ?? entry.kind}`,
    changes: [],
  });
  proposal.changes = entry.changes.map((c, i) => ({
    id: `c${i}`,
    start: c.offset,
    end: c.offset + c.after.length,
    original: c.after,
    replacement: c.before,
    before: c.ctxBefore,
    after: c.ctxAfter,
  }));
  // The stored offsets belong to the text right after the edit: unless the document is still
  // exactly that, the proposal is looked up by content (see resolveProposal).
  proposal.baseHash = "";
  const r = await applyProposal(port, proposal, deps);
  if (r.status === "applied") deps.history.mark(entryId, "reverted");
  return r;
}

export { inverseChanges };
