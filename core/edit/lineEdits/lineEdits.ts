import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { stripLineNumberPrefixes } from "../../tools/implementations/readBudget";

/** The lines of a file, each with its own line break: a file can have both kinds. */
interface Line {
  text: string;
  eol: string;
}
function linesOf(content: string): Line[] {
  return (content.match(/[^\n]*\n|[^\n]+$/g) ?? []).map((l) => {
    const eol = l.endsWith("\r\n") ? "\r\n" : l.endsWith("\n") ? "\n" : "";
    return { text: l.slice(0, l.length - eol.length), eol };
  });
}

/**
 * `added` in place of the lines from..to. Every other line stays as it is to the byte, and the file
 * ends as it did, with a line break or without.
 */
function splice(
  lines: Line[],
  from: number,
  to: number,
  added: string[],
): string {
  const near = [lines[from], lines[from - 1], lines[0]].find((l) => l?.eol);
  const eol = near?.eol || "\n";
  const next = [
    ...lines.slice(0, from),
    ...added.map((text) => ({ text, eol })),
    ...lines.slice(to),
  ];
  // a new file ends with a line break
  const ended = lines.length === 0 || !!lines[lines.length - 1].eol;
  return next
    .map((l, i) =>
      i < next.length - 1
        ? l.text + (l.eol || eol)
        : l.text + (ended ? l.eol || eol : ""),
    )
    .join("");
}

function textToLines(text: string): string[] {
  const cleaned = stripLineNumberPrefixes(text).replace(/\r\n/g, "\n");
  if (cleaned === "") return [];
  return (cleaned.endsWith("\n") ? cleaned.slice(0, -1) : cleaned).split("\n");
}

function requireInt(value: unknown, name: string): number {
  const n = typeof value === "string" ? parseInt(value, 10) : (value as number);
  if (typeof n !== "number" || !Number.isInteger(n)) {
    throw new ContinueError(
      ContinueErrorReason.InvalidLineNumber,
      `${name} must be an integer line number`,
    );
  }
  return n;
}

/** A missing text is not an empty one: that would delete the lines without being asked to. */
function requireText(value: unknown, hint = ""): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every((l) => typeof l === "string")) {
    return value.join("\n");
  }
  if (value && typeof value === "object") return JSON.stringify(value, null, 2);
  throw new ContinueError(
    ContinueErrorReason.Unspecified,
    `newText is missing, so nothing was changed. ${hint}`.trim(),
  );
}

/** Replace lines startLine..endLine (1-based, inclusive). Empty newText deletes them. */
export function applyReplaceLines(
  file: string,
  startLine: unknown,
  endLine: unknown,
  newText: unknown,
): string {
  const start = requireInt(startLine, "startLine");
  let end = requireInt(endLine, "endLine");
  const text = requireText(newText, "To delete the lines, send an empty one.");
  const lines = linesOf(file);
  const trailingNewline = !!lines[lines.length - 1]?.eol;
  // the empty "line" some editors show after the last line break
  if (end === lines.length + 1 && start <= lines.length && trailingNewline) {
    end = lines.length;
  }
  if (start < 1 || end < start) {
    throw new ContinueError(
      ContinueErrorReason.InvalidLineNumber,
      `Invalid range ${start}-${end}. Lines are 1-based and endLine must be >= startLine.`,
    );
  }
  if (end > lines.length) {
    throw new ContinueError(
      ContinueErrorReason.InvalidLineNumber,
      `Range ${start}-${end} is outside the file (${lines.length} lines). Re-read the file; line numbers may have shifted after an earlier edit.`,
    );
  }
  const added = textToLines(text);
  if (
    added.length === end - start + 1 &&
    added.every((l, i) => l === lines[start - 1 + i].text)
  ) {
    throw new ContinueError(
      ContinueErrorReason.Unspecified,
      `Lines ${start}-${end} are already exactly this text, nothing is left to change. Go on with the next step.`,
    );
  }
  return splice(lines, start - 1, end, added);
}

/** Insert newText after line `afterLine` (0 = top of file). */
export function applyInsertLines(
  file: string,
  afterLine: unknown,
  newText: unknown,
): string {
  const after = requireInt(afterLine, "afterLine");
  const lines = linesOf(file);
  if (after < 0 || after > lines.length) {
    throw new ContinueError(
      ContinueErrorReason.InvalidLineNumber,
      `afterLine ${after} is outside the file (${lines.length} lines). Use 0 to insert at the top. Re-read the file if line numbers may have shifted.`,
    );
  }
  const inserted = textToLines(requireText(newText));
  if (inserted.length === 0) {
    throw new ContinueError(
      ContinueErrorReason.Unspecified,
      "newText is empty; nothing to insert.",
    );
  }
  return splice(lines, after, after, inserted);
}

export { stripLineNumberPrefixes };
