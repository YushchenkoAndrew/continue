/** A `/** ... *\/` block or `//` lines directly above `startLine`; the first line of that block. */
export function leadingCommentStart(
  lines: string[],
  startLine: number,
): number | undefined {
  let i = startLine - 1;
  if (i < 0) return undefined;
  const above = lines[i].trim();
  if (above.endsWith("*/")) {
    for (let n = 0; i >= 0 && n < 400; i--, n++) {
      if (lines[i].includes("/*")) return i;
    }
    return undefined;
  }
  // `#` only as a "# comment" (Python, shell): not Rust attributes (#[...]) or C directives
  const isLineComment = (s: string) =>
    s.startsWith("//") || /^#(\s|#|$)/.test(s);
  if (isLineComment(above)) {
    while (i - 1 >= 0 && isLineComment(lines[i - 1].trim())) i--;
    return i;
  }
  return undefined;
}
