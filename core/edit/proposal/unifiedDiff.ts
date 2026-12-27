/**
 * Unified diffs (`diff -u`, `git diff`, what chat models write in ```diff blocks) as edit
 * proposals.
 *
 * A hunk is located by its content, never trusted by line number: the lines it expects to find
 * (context + removed) must occur in the file exactly once. Several matches are accepted only when
 * exactly one of them sits where the hunk header says it should. A hunk whose result is already
 * in the file is reported as applied; a hunk that cannot be found is reported, not guessed.
 * Each hunk can be accepted or rejected on its own.
 */

import { ChangeSpec } from "./proposal";
import { detectEol, lineStarts } from "./text";

export interface Hunk {
  /** 1-based first line in the old file, from the header (a hint only) */
  oldStart: number;
  /** lines the hunk expects to replace (context + removed) */
  old: string[];
  /** lines it leaves there (context + added) */
  next: string[];
  /** the hunk header's trailing section text */
  heading?: string;
}

export interface FileDiff {
  oldPath?: string; // undefined for a new file
  newPath?: string; // undefined for a deleted file
  hunks: Hunk[];
}

export class DiffParseError extends Error {}

const stripPrefix = (p: string) =>
  p === "/dev/null" ? undefined : p.replace(/^[ab]\//, "").replace(/\t.*$/, "");

export function parseUnifiedDiff(text: string): FileDiff[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const files: FileDiff[] = [];
  let cur: FileDiff | undefined;
  let hunk: Hunk | undefined;
  let i = 0;
  let sawHeaderlessHunk = false;

  const closeHunk = () => {
    if (hunk && cur) cur.hunks.push(hunk);
    hunk = undefined;
  };

  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
      closeHunk();
      cur = {
        oldPath: stripPrefix(line.slice(4).trim()),
        newPath: stripPrefix(lines[i + 1].slice(4).trim()),
        hunks: [],
      };
      files.push(cur);
      i += 2;
      continue;
    }
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@\s?(.*)$/.exec(line);
    if (h) {
      closeHunk();
      if (!cur) {
        // a bare hunk with no file header: applies to whatever file the caller names
        cur = { hunks: [] };
        files.push(cur);
        sawHeaderlessHunk = true;
      }
      hunk = {
        oldStart: Number(h[1]),
        old: [],
        next: [],
        heading: h[5] || undefined,
      };
      i++;
      continue;
    }
    if (hunk) {
      if (line.startsWith("\\")) {
        // "\ No newline at end of file": not content
      } else if (line.startsWith("+")) {
        hunk.next.push(line.slice(1));
      } else if (line.startsWith("-")) {
        hunk.old.push(line.slice(1));
      } else if (line.startsWith(" ") || line === "") {
        // a blank context line is often written without its leading space
        if (line === "" && i === lines.length - 1) {
          // trailing newline of the whole text
        } else {
          const content = line.slice(1);
          hunk.old.push(content);
          hunk.next.push(content);
        }
      } else if (line.startsWith("diff ") || line.startsWith("index ")) {
        closeHunk();
      } else {
        closeHunk();
      }
    }
    i++;
  }
  closeHunk();
  files.forEach(
    (f) => (f.hunks = f.hunks.filter((x) => x.old.length + x.next.length > 0)),
  );
  const out = files.filter(
    (f) => f.hunks.length > 0 || f.oldPath !== f.newPath,
  );
  if (out.length === 0 && !sawHeaderlessHunk) {
    throw new DiffParseError(
      "No unified diff found (expected '@@ -a,b +c,d @@' hunks).",
    );
  }
  return out;
}

export type HunkStatus =
  | { status: "ready"; change: ChangeSpec }
  | { status: "already-applied" }
  | { status: "not-found" }
  | { status: "ambiguous"; candidates: number[] }
  | { status: "overlap" };

export interface HunkPlan {
  index: number;
  heading?: string;
  /** 1-based line where the hunk applies (when ready) */
  line?: number;
  result: HunkStatus;
}

const norm = (s: string) => s.replace(/\s+$/, "");

/** Positions (0-based line) at which `pattern` matches `lines`, comparing without trailing blanks. */
function matchesAt(lines: string[], pattern: string[]): number[] {
  if (pattern.length === 0) return [];
  const found: number[] = [];
  const first = norm(pattern[0]);
  for (let i = 0; i + pattern.length <= lines.length; i++) {
    if (norm(lines[i]) !== first) continue;
    let ok = true;
    for (let j = 1; j < pattern.length; j++) {
      if (norm(lines[i + j]) !== norm(pattern[j])) {
        ok = false;
        break;
      }
    }
    if (ok) found.push(i);
  }
  return found;
}

/** Plan every hunk of `file` against `text`. Hunks are independent: some may be ready, others not. */
export function planHunks(file: FileDiff, text: string): HunkPlan[] {
  const eol = detectEol(text);
  const docLines = text.split("\n").map((l) => l.replace(/\r$/, ""));
  const starts = lineStarts(text);
  const hadFinalNewline = text.endsWith("\n");
  const plans: HunkPlan[] = [];
  const taken: [number, number][] = [];

  file.hunks.forEach((hunk, index) => {
    const base = { index, heading: hunk.heading };
    // A hunk that only adds lines has nothing to find: use the position from its header.
    if (hunk.old.length === 0) {
      const line = Math.min(
        Math.max(hunk.oldStart, 0),
        docLines.length - (hadFinalNewline ? 1 : 0),
      );
      const at = line >= starts.length ? text.length : starts[line];
      plans.push({
        ...base,
        line: line + 1,
        result: {
          status: "ready",
          change: {
            start: at,
            end: at,
            replacement: hunk.next.join(eol) + eol,
          },
        },
      });
      return;
    }

    let positions = matchesAt(docLines, hunk.old);
    if (positions.length === 0) {
      // already applied?
      if (hunk.next.length > 0 && matchesAt(docLines, hunk.next).length > 0) {
        plans.push({ ...base, result: { status: "already-applied" } });
      } else {
        plans.push({ ...base, result: { status: "not-found" } });
      }
      return;
    }
    if (positions.length > 1) {
      const hint = hunk.oldStart - 1;
      const exact = positions.filter((p) => p === hint);
      if (exact.length === 1) positions = exact;
      else {
        plans.push({
          ...base,
          result: {
            status: "ambiguous",
            candidates: positions.map((p) => p + 1),
          },
        });
        return;
      }
    }
    const first = positions[0];
    const last = first + hunk.old.length; // exclusive
    if (taken.some(([a, b]) => first < b && last > a)) {
      plans.push({ ...base, result: { status: "overlap" } });
      return;
    }
    taken.push([first, last]);

    const start = starts[first];
    const reachesEnd = last >= docLines.length - (hadFinalNewline ? 1 : 0);
    const end = reachesEnd ? text.length : starts[last];
    const endsWithEol = reachesEnd ? hadFinalNewline : true;
    // the lines of the file that stay as they are keep their exact text (indentation, trailing blanks)
    const replacement =
      hunk.next.join(eol) + (endsWithEol && hunk.next.length > 0 ? eol : "");
    plans.push({
      ...base,
      line: first + 1,
      result: { status: "ready", change: { start, end, replacement } },
    });
  });
  return plans;
}

/** Whole text of a new file from its hunks (`--- /dev/null`). */
export function newFileText(file: FileDiff): string {
  return file.hunks.flatMap((h) => h.next).join("\n") + "\n";
}
