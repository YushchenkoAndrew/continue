/**
 * Text helpers of the edit proposal engine: line endings, indentation and offsets.
 * Pure functions on strings; offsets are UTF-16 code units, as in VS Code documents.
 */

export type Eol = "\n" | "\r\n";

/** The line ending the document uses (the more frequent one when mixed; "\n" when it has none). */
export function detectEol(text: string): Eol {
  let crlf = 0;
  let lf = 0;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
    if (i > 0 && text.charCodeAt(i - 1) === 13) crlf++;
    else lf++;
  }
  return crlf > lf ? "\r\n" : "\n";
}

/** Give `text` the line ending of the document. Lone "\r" (old Mac) counts as a line break. */
export function withEol(text: string, eol: Eol): string {
  return text.replace(/\r\n|\r|\n/g, eol);
}

export interface IndentStyle {
  /** "\t" or a run of spaces: one level of indentation */
  unit: string;
}

/**
 * The indentation of a file: tabs when most indented lines start with a tab, otherwise the most
 * common step between neighbouring indented lines (2 or 4 spaces in practice).
 */
export function detectIndent(text: string): IndentStyle {
  let tabs = 0;
  let spaces = 0;
  const steps = new Map<number, number>();
  let prev = 0;
  let seen = 0;
  for (const line of text.split("\n")) {
    if (seen++ > 2000) break;
    if (line.trim() === "") continue;
    const m = /^[ \t]*/.exec(line)![0];
    if (m[0] === "\t") tabs++;
    else if (m.length > 0) {
      spaces++;
      const delta = Math.abs(m.length - prev);
      if (delta > 0 && delta <= 8)
        steps.set(delta, (steps.get(delta) ?? 0) + 1);
    }
    prev = m[0] === "\t" ? 0 : m.length;
  }
  if (tabs > spaces) return { unit: "\t" };
  let best = 4;
  let bestCount = 0;
  for (const [step, n] of steps) {
    if (n > bestCount || (n === bestCount && step < best)) {
      best = step;
      bestCount = n;
    }
  }
  return { unit: " ".repeat(spaces === 0 ? 2 : best) };
}

export function leadingWhitespace(line: string): string {
  return /^[ \t]*/.exec(line)![0];
}

/** Offsets at which each line starts (always has at least one entry). */
export function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
    starts.push(i + 1);
  }
  return starts;
}

/** 0-based line containing `offset`. */
export function lineOfOffset(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Change the indentation of a block of code so that its first line sits at `targetIndent`
 * (the indentation of the line it is inserted into) and the relative structure is kept.
 *
 *  - the common leading whitespace of the block is removed,
 *  - `targetIndent` is added to every non-empty line, except the first when the block starts in
 *    the middle of a line (`startsMidLine`: the line already has its indentation),
 *  - when the block is indented with another unit than the document (4 spaces vs tabs), the
 *    leading whitespace of each line is converted level by level, only if every indented line of
 *    the block is a whole number of the block's own unit (otherwise it is left as written).
 */
export function fitBlockToIndent(
  block: string,
  opts: { targetIndent: string; startsMidLine: boolean; docUnit: string },
): string {
  const eol = block.includes("\r\n") ? "\r\n" : "\n";
  const lines = block.split(/\r\n|\r|\n/);

  // The first line of a block pasted from a chat message often has no indentation while the rest
  // does; measure the common indent over lines after the first when the first has none.
  const nonEmpty = lines.filter((l) => l.trim() !== "");
  if (nonEmpty.length === 0) return block;
  let common: string | undefined;
  for (const l of nonEmpty) {
    const ws = leadingWhitespace(l);
    if (common === undefined) common = ws;
    else {
      let i = 0;
      while (i < common.length && i < ws.length && common[i] === ws[i]) i++;
      common = common.slice(0, i);
    }
  }
  const strip = common ?? "";

  const blockUnit = guessUnit(
    lines.map((l) => leadingWhitespace(l).slice(strip.length)),
  );

  const out = lines.map((l, i) => {
    if (l.trim() === "") return "";
    let rest = l.startsWith(strip) ? l.slice(strip.length) : l.trimStart();
    if (blockUnit && blockUnit !== opts.docUnit) {
      const ws = leadingWhitespace(rest);
      const levels = ws.length / blockUnit.length;
      if (Number.isInteger(levels) && ws === blockUnit.repeat(levels)) {
        rest = opts.docUnit.repeat(levels) + rest.slice(ws.length);
      }
    }
    if (i === 0 && opts.startsMidLine) return rest;
    return opts.targetIndent + rest;
  });
  return out.join(eol);
}

/** The indentation unit a block uses, if its indented lines are consistent. */
function guessUnit(relativeIndents: string[]): string | undefined {
  const indented = relativeIndents.filter((s) => s.length > 0);
  if (indented.length === 0) return undefined;
  if (indented.every((s) => /^\t+$/.test(s))) return "\t";
  if (indented.every((s) => /^ +$/.test(s))) {
    const smallest = Math.min(...indented.map((s) => s.length));
    return indented.every((s) => s.length % smallest === 0)
      ? " ".repeat(smallest)
      : undefined;
  }
  return undefined; // mixed tabs and spaces: leave it alone
}

/**
 * Surround `selected` with `open` and `close` lines, indenting the selected lines one level
 * deeper than the line that opens the wrapper: `if (x) {` ... `}`.
 */
export function wrapBlock(
  selected: string,
  opts: { open: string; close: string; unit: string },
): string {
  const eol = selected.includes("\r\n") ? "\r\n" : "\n";
  const lines = selected.split(/\r\n|\r|\n/);
  const firstContent = lines.find((l) => l.trim() !== "");
  const indent = firstContent ? leadingWhitespace(firstContent) : "";
  const inner = lines.map((l) => (l.trim() === "" ? "" : opts.unit + l));
  return [indent + opts.open, ...inner, indent + opts.close].join(eol);
}
