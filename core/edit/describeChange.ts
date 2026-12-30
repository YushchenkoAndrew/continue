import { structuredPatch } from "diff";
import type { DiffHunk, FileChange } from "../tools/approval/plan";

/** Lines of the excerpt that is kept of one file: enough to see what happens, not the file. */
const EXCERPT_LINES = 60;
const EXCERPT_WIDTH = 300;

type Described = Pick<
  FileChange,
  "added" | "removed" | "line" | "hunks" | "left"
>;

/** Counts and an excerpt of an edit, by lines, whatever the line endings. */
export function describeChange(before: string, after: string): Described {
  const lf = (s: string) => s.replace(/\r\n/g, "\n");
  const patch = structuredPatch("", "", lf(before), lf(after), "", "", {
    context: 2,
  });
  const changed = (l: string) => l[0] === "+" || l[0] === "-";
  let added = 0;
  let removed = 0;
  let line: number | undefined;
  let room = EXCERPT_LINES;
  let left = 0;
  const hunks: DiffHunk[] = [];
  for (const h of patch.hunks) {
    // "\\ No newline at end of file" is not a line
    const lines = h.lines.filter((l) => !l.startsWith("\\"));
    added += lines.filter((l) => l[0] === "+").length;
    removed += lines.filter((l) => l[0] === "-").length;
    line ??= Math.max(1, h.newStart) + lines.findIndex(changed);
    const kept = lines.slice(0, room);
    room -= kept.length;
    left += lines.slice(kept.length).filter(changed).length;
    if (kept.some(changed))
      hunks.push({
        old: h.oldStart,
        new: h.newStart,
        lines: kept.map((l) =>
          l.length > EXCERPT_WIDTH ? `${l.slice(0, EXCERPT_WIDTH)}…` : l,
        ),
      });
  }
  return {
    added,
    removed,
    ...(line ? { line } : {}),
    ...(hunks.length ? { hunks } : {}),
    ...(left ? { left } : {}),
  };
}
