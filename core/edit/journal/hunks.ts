/** Line hunks of a change: how they are computed, found again and undone. Pure functions. */
import { createHash } from "crypto";
import { diffArrays } from "diff";

import type { ChangeSpec } from "../proposal/proposal";
import type { Hunk } from "./types";

const CONTEXT = 3;
/** A moved block without any matching context needs this much text to be unmistakable. */
const DISTINCTIVE = 24;

export function hashText(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

export function computeHunks(before: string, after: string): Hunk[] {
  if (before === after) return [];
  const a = before.split("\n");
  const b = after.split("\n");
  // diffing only the part between the common ends keeps large files cheap
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail++;
  }

  const hunks: Hunk[] = [];
  let oldLine = head;
  let line = head;
  let open: Hunk | undefined;
  const close = () => {
    if (!open) return;
    open.ctxAfter = b.slice(
      open.line + open.after.length,
      open.line + open.after.length + CONTEXT,
    );
    hunks.push(open);
    open = undefined;
  };
  const start = () =>
    (open ??= {
      line,
      oldLine,
      before: [],
      after: [],
      ctxBefore: b.slice(Math.max(0, line - CONTEXT), line),
      ctxAfter: [],
    });

  for (const part of diffArrays(
    a.slice(head, a.length - tail),
    b.slice(head, b.length - tail),
  )) {
    const lines = part.value as string[];
    if (part.removed) {
      start().before.push(...lines);
      oldLine += lines.length;
    } else if (part.added) {
      start().after.push(...lines);
      line += lines.length;
    } else {
      close();
      oldLine += lines.length;
      line += lines.length;
    }
  }
  close();
  return hunks;
}

const matches = (lines: string[], at: number, block: string[]) =>
  at >= 0 &&
  at + block.length <= lines.length &&
  block.every((l, i) => lines[at + i] === l);

/** Where the block a hunk left behind is now, or why it cannot be told. */
function locate(
  lines: string[],
  h: Hunk,
): number | "original-changed" | "ambiguous-anchor" {
  const size = h.after.length;
  for (let k = CONTEXT; k >= 0; k--) {
    const above = h.ctxBefore.slice(Math.max(0, h.ctxBefore.length - k));
    const below = h.ctxAfter.slice(0, k);
    if (k === 0 && h.after.join("").trim().length < DISTINCTIVE) break;
    const found: number[] = [];
    for (let p = above.length; p + size <= lines.length; p++) {
      if (
        matches(lines, p, h.after) &&
        matches(lines, p - above.length, above) &&
        matches(lines, p + size, below)
      ) {
        found.push(p);
        if (found.length > 1) break;
      }
    }
    if (found.length === 1) return found[0];
    if (found.length > 1) return "ambiguous-anchor";
  }
  return "original-changed";
}

export type Inverted =
  | { ok: true; text: string }
  | { ok: false; reason: "original-changed" | "ambiguous-anchor" | "overlap" };

/**
 * Undo `hunks` in `current`. `exact` says `current` is byte for byte what the change left, so
 * the recorded positions can be used. Otherwise every block must be found again unambiguously;
 * one that was edited since makes the whole operation a conflict.
 */
export function invertHunks(
  current: string,
  hunks: Hunk[],
  exact: boolean,
): Inverted {
  const lines = current.split("\n");
  const placed: { at: number; h: Hunk }[] = [];
  for (const h of hunks) {
    const at = exact ? h.line : locate(lines, h);
    if (typeof at !== "number") return { ok: false, reason: at };
    if (!matches(lines, at, h.after)) {
      return { ok: false, reason: "original-changed" };
    }
    placed.push({ at, h });
  }
  placed.sort((x, y) => y.at - x.at);
  for (let i = 1; i < placed.length; i++) {
    if (placed[i].at + placed[i].h.after.length > placed[i - 1].at) {
      return { ok: false, reason: "overlap" };
    }
  }
  for (const { at, h } of placed) {
    lines.splice(at, h.after.length, ...h.before);
  }
  return { ok: true, text: lines.join("\n") };
}

/**
 * The smallest set of whole-line changes (as offsets into `base`) that turns it into `content`.
 * Lines between two changes are not part of either, so editing them meanwhile stays possible.
 */
export function lineChanges(base: string, content: string): ChangeSpec[] {
  const lines = base.split("\n");
  const offsets = [0];
  for (const l of lines)
    offsets.push(offsets[offsets.length - 1] + l.length + 1);
  return computeHunks(base, content).map((h) => {
    const end = h.oldLine + h.before.length;
    const text = h.after.join("\n");
    if (end < lines.length) {
      return {
        start: offsets[h.oldLine],
        end: offsets[end],
        replacement: h.after.length ? text + "\n" : "",
      };
    }
    // the change reaches the end of the file, where there is no line break to take along
    if (h.oldLine === 0)
      return { start: 0, end: base.length, replacement: text };
    return {
      start: offsets[h.oldLine] - 1,
      end: base.length,
      replacement: h.after.length ? "\n" + text : "",
    };
  });
}

/** The same change: the same old lines replaced by the same new ones. */
export function sameHunk(a: Hunk, b: Hunk): boolean {
  return (
    a.oldLine === b.oldLine &&
    a.before.join("\n") === b.before.join("\n") &&
    a.after.join("\n") === b.after.join("\n")
  );
}

export function hunkSize(hunks: Hunk[]): number {
  let n = 0;
  for (const h of hunks) {
    for (const list of [h.before, h.after]) {
      for (const l of list) n += l.length + 1;
    }
  }
  return n;
}
