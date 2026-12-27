/**
 * Edit proposals: one small, pure abstraction for "change this document like so".
 *
 * Insert at the cursor, replace the selection, replace a range or a symbol, insert before or
 * after a symbol, wrap a selection, apply the hunks of a patch, apply a chat code block: all of
 * them end up as a list of text changes against the text that was in the editor when the edit
 * was proposed. This module decides whether those changes still apply to the text that is in the
 * editor now, and where; it never touches the editor itself.
 *
 * The rules, in short:
 *   - a change records the original text of its range and a few characters on each side;
 *   - the change applies at the same place when the text there is unchanged;
 *   - otherwise it is moved only when the original text with its surroundings occurs exactly
 *     once in the current text;
 *   - otherwise it is a conflict. Nothing is guessed, nothing is fuzzily matched.
 */

import { fingerprint } from "../../autocomplete/util/completionScope";

import { Eol, detectEol, withEol } from "./text";

export type EditKind =
  | "insert-at-cursor"
  | "replace-selection"
  | "replace-range"
  | "replace-symbol"
  | "insert-before-symbol"
  | "insert-after-symbol"
  | "wrap-selection"
  | "chat-block"
  | "patch"
  | "multi";

/** How much text on each side of a change is kept as its anchor. */
export const ANCHOR_LENGTH = 48;

export interface ProposedChange {
  /** unique within the proposal */
  id: string;
  /** offsets into the base text */
  start: number;
  end: number;
  /** the text of [start, end) when the change was proposed */
  original: string;
  replacement: string;
  /** up to ANCHOR_LENGTH characters before `start` and after `end` */
  before: string;
  after: string;
}

export interface EditProposal {
  id: string;
  uri: string;
  baseVersion: number;
  /** fingerprint of the whole base text: tells "same text" from "same version number" */
  baseHash: string;
  kind: EditKind;
  /** changes that belong together get the same group (one undo step, one history entry) */
  group: string;
  description?: string;
  createdAt: number;
  changes: ProposedChange[];
}

export interface ChangeSpec {
  start: number;
  end: number;
  replacement: string;
}

export class ProposalError extends Error {}

let counter = 0;
function nextId(prefix: string): string {
  counter = (counter + 1) % 1_000_000;
  return `${prefix}${Date.now().toString(36)}${counter.toString(36)}`;
}

/**
 * Build a proposal against `baseText`. Ranges must be inside the text and must not overlap; the
 * replacement text gets the document's line ending.
 */
export function createProposal(
  baseText: string,
  init: {
    uri: string;
    version: number;
    kind: EditKind;
    group?: string;
    description?: string;
    changes: ChangeSpec[];
  },
): EditProposal {
  const eol = detectEol(baseText);
  const sorted = [...init.changes].sort(
    (a, b) => a.start - b.start || a.end - b.end,
  );
  for (let i = 0; i < sorted.length; i++) {
    const c = sorted[i];
    if (
      !Number.isInteger(c.start) ||
      !Number.isInteger(c.end) ||
      c.start < 0 ||
      c.end < c.start ||
      c.end > baseText.length
    ) {
      throw new ProposalError(
        `Range ${c.start}-${c.end} is outside the document (length ${baseText.length}).`,
      );
    }
    if (
      i > 0 &&
      (c.start < sorted[i - 1].end ||
        (c.start === sorted[i - 1].start && c.end === sorted[i - 1].end))
    ) {
      throw new ProposalError("Two changes of one proposal overlap.");
    }
  }
  const group = init.group ?? nextId("g");
  return {
    id: nextId("p"),
    uri: init.uri,
    baseVersion: init.version,
    baseHash: fingerprint(baseText),
    kind: init.kind,
    group,
    description: init.description,
    createdAt: Date.now(),
    changes: sorted.map((c, i) => ({
      id: `c${i}`,
      start: c.start,
      end: c.end,
      original: baseText.slice(c.start, c.end),
      replacement: withEol(c.replacement, eol),
      before: baseText.slice(Math.max(0, c.start - ANCHOR_LENGTH), c.start),
      after: baseText.slice(c.end, c.end + ANCHOR_LENGTH),
    })),
  };
}

export type ConflictReason =
  /** the text the change replaces is no longer there */
  | "original-changed"
  /** the text is there more than once now, so the place cannot be told */
  | "ambiguous-anchor"
  /** two changes would touch the same text after being placed */
  | "overlap"
  /** the document is not the one the proposal was made for */
  | "different-document";

export interface ResolvedChange {
  id: string;
  /** offsets into the current text */
  start: number;
  end: number;
  replacement: string;
  /** the change had to be moved because text before it was edited */
  moved: boolean;
}

export type Resolution =
  | {
      status: "ready";
      changes: ResolvedChange[];
      /** at least one change was moved to a new offset */
      reanchored: boolean;
      /** the document version differs from the one the proposal was made for */
      versionChanged: boolean;
      /** changes dropped because they would change nothing */
      dropped: { id: string; why: "no-op" | "already-present" }[];
    }
  | { status: "noop"; why: "no-op" | "already-present" }
  | { status: "conflict"; reason: ConflictReason; changeId?: string };

/** Count occurrences of `needle` in `haystack`, stopping at 2. Returns [count, firstIndex]. */
function findUnique(haystack: string, needle: string): [number, number] {
  const first = haystack.indexOf(needle);
  if (first === -1) return [0, -1];
  const second = haystack.indexOf(needle, first + 1);
  return [second === -1 ? 1 : 2, first];
}

/** A moved change needs at least this much text to look for, or "unique" means nothing. */
const MIN_SEARCH_TEXT = 8;

function appliesAtOriginalPlace(c: ProposedChange, text: string): boolean {
  // no text around it and nothing replaced: it was proposed for an empty document
  if (c.before === "" && c.after === "" && c.original === "")
    return text === "";
  if (c.end > text.length) return false;
  if (text.slice(c.start, c.end) !== c.original) return false;
  if (text.slice(Math.max(0, c.start - c.before.length), c.start) !== c.before)
    return false;
  if (text.slice(c.end, c.end + c.after.length) !== c.after) return false;
  return true;
}

/**
 * Decide where each change of `proposal` applies in `currentText`.
 * `currentVersion` is informational (it is reported back, not trusted): the text is what counts.
 */
export function resolveProposal(
  proposal: EditProposal,
  currentText: string,
  currentVersion: number,
  opts: { uri?: string } = {},
): Resolution {
  if (opts.uri !== undefined && opts.uri !== proposal.uri) {
    return { status: "conflict", reason: "different-document" };
  }
  const eol: Eol = detectEol(currentText);
  const resolved: ResolvedChange[] = [];
  const dropped: { id: string; why: "no-op" | "already-present" }[] = [];
  const unchangedDocument = fingerprint(currentText) === proposal.baseHash;

  for (const c of proposal.changes) {
    const replacement = withEol(c.replacement, eol);
    let start = c.start;
    let end = c.end;
    let moved = false;

    if (!unchangedDocument && !appliesAtOriginalPlace(c, currentText)) {
      const probe = c.before + c.original + c.after;
      const [count, index] =
        probe.trim().length >= MIN_SEARCH_TEXT
          ? findUnique(currentText, probe)
          : [0, -1];
      if (count === 0) {
        // maybe it was applied already (the same block pasted twice, or typed by hand)
        const applied = c.before + replacement + c.after;
        if (
          c.replacement !== c.original &&
          applied.trim().length >= MIN_SEARCH_TEXT &&
          currentText.includes(applied)
        ) {
          dropped.push({ id: c.id, why: "already-present" });
          continue;
        }
        return {
          status: "conflict",
          reason: "original-changed",
          changeId: c.id,
        };
      }
      if (count > 1) {
        return {
          status: "conflict",
          reason: "ambiguous-anchor",
          changeId: c.id,
        };
      }
      start = index + c.before.length;
      end = start + c.original.length;
      moved = start !== c.start;
    }

    const current = currentText.slice(start, end);
    if (current === replacement) {
      dropped.push({ id: c.id, why: "no-op" });
      continue;
    }
    if (
      c.original === "" &&
      replacement.trim() !== "" &&
      replacement.length >= 4
    ) {
      // an insertion of text that is already right there (applied twice, or typed by hand)
      const n = replacement.length;
      if (
        currentText.startsWith(replacement, start) ||
        currentText.slice(Math.max(0, start - n), start) === replacement
      ) {
        dropped.push({ id: c.id, why: "already-present" });
        continue;
      }
    }
    resolved.push({ id: c.id, start, end, replacement, moved });
  }

  resolved.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < resolved.length; i++) {
    if (
      resolved[i].start < resolved[i - 1].end ||
      resolved[i].start === resolved[i - 1].start
    ) {
      return {
        status: "conflict",
        reason: "overlap",
        changeId: resolved[i].id,
      };
    }
  }

  if (resolved.length === 0) {
    return { status: "noop", why: dropped[0]?.why ?? "no-op" };
  }
  return {
    status: "ready",
    changes: resolved,
    reanchored: resolved.some((r) => r.moved),
    versionChanged: currentVersion !== proposal.baseVersion,
    dropped,
  };
}

/** The text after applying resolved changes (used for previews and for tests). */
export function applyResolved(text: string, changes: ResolvedChange[]): string {
  let out = "";
  let at = 0;
  for (const c of [...changes].sort((a, b) => a.start - b.start)) {
    out += text.slice(at, c.start) + c.replacement;
    at = c.end;
  }
  return out + text.slice(at);
}

/** A proposal that holds only the chosen changes: per-hunk accept (the others stay pending). */
export function subsetOf(proposal: EditProposal, ids: string[]): EditProposal {
  const keep = new Set(ids);
  return {
    ...proposal,
    changes: proposal.changes.filter((c) => keep.has(c.id)),
  };
}

/**
 * The changes that undo `changes` once they are applied to `textBefore`: the same places in the
 * new text, with the old text as replacement. Used by edit history to offer "revert".
 */
export function inverseChanges(
  textBefore: string,
  changes: ResolvedChange[],
): ChangeSpec[] {
  let shift = 0;
  const out: ChangeSpec[] = [];
  for (const c of [...changes].sort((a, b) => a.start - b.start)) {
    const start = c.start + shift;
    out.push({
      start,
      end: start + c.replacement.length,
      replacement: textBefore.slice(c.start, c.end),
    });
    shift += c.replacement.length - (c.end - c.start);
  }
  return out;
}
