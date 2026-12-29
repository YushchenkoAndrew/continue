/**
 * How many tokens a text takes, without a tokenizer: close enough to decide how much of a result
 * goes into a request, and fast enough for a result of hundreds of kilobytes.
 *
 * The weights are fitted to the vocabulary of Qwen3.5 on source, numbered source, documentation,
 * search results and Git output (error usually below 10%, 20% at worst). A flat number of
 * characters per token is off by up to 45% on the same texts, in both directions: numbered lines
 * cost a token per digit, long identifiers next to nothing per letter. What the server counts
 * corrects the rest while working (see `calibrate`).
 */

const WORD = 0.88;
/** For every letter after the sixth of a word. */
const LONG = 0.11;
/** aB: a word within a word. */
const HUMP = 0.28;
const DIGIT = 1.6;
const MARKS = 0.92;
const LINE = 1.33;

const isLower = (c: number) => c >= 97 && c <= 122;
const isUpper = (c: number) => c >= 65 && c <= 90;
const isDigit = (c: number) => c >= 48 && c <= 57;
const isSpace = (c: number) => c === 32 || c === 9 || c === 13;

export function estimateTokens(text: string, factor = 1): number {
  let sum = 0;
  let word = 0;
  let marks = false;
  let blank = false; // in a run of line ends
  let lower = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (isLower(c) || isUpper(c) || c > 0x2ff) {
      if (word === 0) sum += WORD;
      else {
        if (word >= 6) sum += c > 0x2ff ? 0.5 : LONG;
        if (lower && isUpper(c)) sum += HUMP;
      }
      word++;
      lower = isLower(c);
      marks = blank = false;
      continue;
    }
    word = 0;
    lower = false;
    if (isDigit(c)) {
      sum += DIGIT;
      marks = blank = false;
    } else if (c === 10) {
      if (!blank) sum += LINE;
      blank = true;
      marks = false;
    } else if (isSpace(c)) {
      marks = false;
    } else {
      if (!marks) sum += MARKS;
      marks = true;
      blank = false;
    }
  }
  return Math.ceil(sum * factor);
}

/** How many characters of this kind of text fit into so many tokens. */
export function charsFor(tokens: number, sample: string, factor = 1): number {
  const some = sample.slice(0, 20_000);
  const n = estimateTokens(some, factor);
  return n === 0 ? tokens * 3 : Math.floor((tokens * some.length) / n);
}

/**
 * The factor between what was estimated for whole requests and what the server counted, smoothed.
 * Values that cannot be about the same text are ignored.
 */
export function calibrate(
  factor: number,
  estimated: number,
  counted: number,
): number {
  if (!(estimated > 500) || !(counted > 0)) return factor;
  const seen = counted / estimated;
  if (seen < 0.5 || seen > 2) return factor;
  return Math.round((factor * 0.7 + seen * 0.3) * 1000) / 1000;
}
