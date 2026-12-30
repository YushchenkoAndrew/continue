import type { LanguageQueryTextEdit } from "../..";

/** Where each line begins and where its text ends, without the line break. */
function linesOf(text: string): { start: number; end: number }[] {
  const lines: { start: number; end: number }[] = [];
  let start = 0;
  for (const m of text.matchAll(/\r\n|\n|\r/g)) {
    lines.push({ start, end: m.index });
    start = m.index + m[0].length;
  }
  lines.push({ start, end: text.length });
  return lines;
}

/**
 * Apply provider edits (0-based line/character ranges) to file contents, as the protocol defines
 * them: a column behind the end of a line is its end, several inserts at one place keep their order.
 * Edits that do not fit the text (another version of the file) or overlap are refused.
 */
export function applyTextEdits(
  content: string,
  edits: LanguageQueryTextEdit[],
): string {
  const lines = linesOf(content);
  const at = (line: number, character: number) => {
    // "the whole file" is often given as the line after the last one
    if (line === lines.length && character === 0) return content.length;
    const l = lines[line];
    if (!l || character < 0)
      throw new Error(
        `The language provider changes line ${line + 1}, and the file has ${lines.length}: it knows another version of the file. Nothing was changed.`,
      );
    return Math.min(l.start + character, l.end);
  };
  const sorted = edits
    .map((e) => ({
      start: at(e.line, e.character),
      end: at(e.endLine, e.endCharacter),
      text: e.newText,
    }))
    // the same replacement from two providers is one
    .filter(
      (e, i, all) =>
        e.start === e.end ||
        all.findIndex(
          (o) => o.start === e.start && o.end === e.end && o.text === e.text,
        ) === i,
    )
    .sort((a, b) => a.start - b.start || a.end - b.end);
  let out = "";
  let done = 0;
  for (const e of sorted) {
    if (e.start < done || e.end < e.start)
      throw new Error(
        "The language provider returned edits that overlap. Nothing was changed.",
      );
    out += content.slice(done, e.start) + e.text;
    done = e.end;
  }
  return out + content.slice(done);
}
