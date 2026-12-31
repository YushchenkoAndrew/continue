/** Lines put into one, with `mark` between them. Not `\s*\n\s*`: that takes the square of a run of spaces. */
export function joinLines(text: string, mark: string): string {
  if (!text.includes("\n")) return text;
  const lines = text.split("\n");
  const last = lines.length - 1;
  return lines
    .map((l, i) =>
      i === 0 ? l.trimEnd() : i === last ? l.trimStart() : l.trim(),
    )
    .filter((l, i) => l || i === 0 || i === last)
    .join(mark);
}
