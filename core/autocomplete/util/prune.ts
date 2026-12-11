import { countTokensTimed } from "./AutocompleteTimings";

/**
 * Same result as pruneLinesFromTop / pruneLinesFromBottom in llm/countTokens, without
 * tokenizing every line of the file first.
 *
 * The originals count the tokens of ALL lines of the text (the whole file above or below the
 * cursor) and then drop lines until the rest fits. Only the lines that end up kept matter, so
 * these walk from the cursor outwards and stop at the first line that does not fit. Token
 * arithmetic is the same (per-line counts plus one token per joining newline), so the output is
 * identical; the work is bounded by the token budget instead of the file size.
 */

/** Keeps the last lines of `text` that fit in `maxTokens`. */
export function pruneLinesFromTopFast(
  text: string,
  maxTokens: number,
  modelName: string,
): string {
  const lines = text.split("\n");
  let cost = 0;
  let start = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    const next =
      cost +
      countTokensTimed(lines[i], modelName) +
      (start < lines.length ? 1 : 0);
    if (next > maxTokens) break;
    cost = next;
    start = i;
  }
  return lines.slice(start).join("\n");
}

/** Keeps the first lines of `text` that fit in `maxTokens`. */
export function pruneLinesFromBottomFast(
  text: string,
  maxTokens: number,
  modelName: string,
): string {
  const lines = text.split("\n");
  let cost = 0;
  let end = 0;
  for (let i = 0; i < lines.length; i++) {
    const next =
      cost + countTokensTimed(lines[i], modelName) + (end > 0 ? 1 : 0);
    if (next > maxTokens) break;
    cost = next;
    end = i + 1;
  }
  return lines.slice(0, end).join("\n");
}
