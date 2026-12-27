import { longestCommonSubsequence } from "../../util/lcs.js";
import { lineIsRepeated } from "../filtering/streamTransforms/lineStream.js";

import {
  lexRulesFor,
  matchBrackets,
  PAIRS,
  scanBrackets,
} from "./delimiters.js";

import type { ILLM } from "../../index.js";

function rewritesLineAbove(completion: string, prefix: string): boolean {
  const lineAbove = prefix
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .slice(-1)[0];
  if (!lineAbove) {
    return false;
  }

  const firstLineOfCompletion = completion
    .split("\n")
    .find((line) => line.trim().length > 0);
  if (!firstLineOfCompletion) {
    return false;
  }
  return lineIsRepeated(lineAbove, firstLineOfCompletion);
}

const MAX_REPETITION_FREQ_TO_CHECK = 3;
function isExtremeRepetition(completion: string): boolean {
  const lines = completion.split("\n");
  if (lines.length < 6) {
    return false;
  }
  for (let freq = 1; freq < MAX_REPETITION_FREQ_TO_CHECK; freq++) {
    const lcs = longestCommonSubsequence(lines[0], lines[freq]);
    if (lcs.length > 5 || lcs.length > lines[0].length * 0.5) {
      let matchCount = 0;
      for (let i = 0; i < lines.length; i += freq) {
        if (lines[i].includes(lcs)) {
          matchCount++;
        }
      }
      if (matchCount * freq > 8 || (matchCount * freq) / lines.length > 0.8) {
        return true;
      }
    }
  }
  return false;
}
function isOnlyWhitespace(completion: string): boolean {
  const whitespaceRegex = /^[\s]+$/;
  return whitespaceRegex.test(completion);
}

function isBlank(completion: string): boolean {
  return completion.trim().length === 0;
}

/**
 * Removes markdown code block delimiters from completion.
 * Removes the first line if it starts with backticks (with optional language name).
 * Removes the last line if it contains only backticks.
 */
function removeBackticks(completion: string): string {
  const lines = completion.split("\n");

  if (lines.length === 0) {
    return completion;
  }

  let startIdx = 0;
  let endIdx = lines.length;

  // Remove first line if it starts with backticks (``` or ```language)
  const firstLineTrimmed = lines[0].trim();
  if (firstLineTrimmed.startsWith("```")) {
    startIdx = 1;
  }

  // Remove last line if it contains only backticks (one or more)
  if (lines.length > startIdx) {
    const lastLineTrimmed = lines[lines.length - 1].trim();
    if (lastLineTrimmed.length > 0 && /^`+$/.test(lastLineTrimmed)) {
      endIdx = lines.length - 1;
    }
  }

  // If we removed lines, return the modified completion
  if (startIdx > 0 || endIdx < lines.length) {
    return lines.slice(startIdx, endIdx).join("\n");
  }

  return completion;
}

const CLOSER_ONLY_LINE = /^[)\]}]+[;,]?$/;

const indentOf = (line: string) => /^[ \t]*/.exec(line)![0];

/**
 * A multi-line completion that ends with closing lines the code after the cursor already has
 * (`}` at the end of the completion and `}` as the next line of the file) would leave two of each.
 * Those last lines are dropped, but only when every condition holds:
 *
 * - the lines equal the next lines of the suffix, including their indentation;
 * - none of their closers belongs to a bracket the completion itself opened;
 * - each closer that has an opener before the cursor has one on a line with that same
 *   indentation, so it is the block the suffix is about to close and not an inner one;
 * - no closer is of the wrong type (malformed output is left as it is).
 *
 * Brackets inside strings and comments are never counted or removed. When in doubt nothing is
 * removed: an
 * extra closer in a suggestion is visible to the user, a missing one breaks the code.
 */
export function trimDuplicateClosers(
  completion: string,
  suffix: string,
  prefix = "",
  filepath?: string,
): string {
  const lines = completion.split("\n");
  if (lines.length < 2) return completion;

  const suffixLines = suffix.split("\n");
  // text after the cursor on the same line is replaced by the completion, not followed by it
  if (suffixLines[0].trim() !== "") return completion;

  const following: string[] = [];
  for (const line of suffixLines) {
    if (line.trim() === "") continue;
    if (!CLOSER_ONLY_LINE.test(line.trim())) break;
    following.push(line.trimEnd());
  }
  if (following.length === 0) return completion;

  // indices of the completion's non-blank lines; the first line continues the cursor's line
  const filled = lines
    .map((line, index) => ({ line: line.trimEnd(), index }))
    .filter((l) => l.line.trim() !== "");

  const text = prefix + completion;
  const brackets = scanBrackets(text, lexRulesFor(filepath));
  const inCode = new Set(brackets.map((b) => b.offset));
  const { openerOf, mismatched } = matchBrackets(brackets);

  const lineStartOffset = (index: number) =>
    prefix.length +
    lines.slice(0, index).reduce((sum, line) => sum + line.length + 1, 0);
  const lineIndentAt = (offset: number) => {
    const start = text.lastIndexOf("\n", offset - 1) + 1;
    return indentOf(text.slice(start));
  };

  const isDuplicate = (index: number, expected: string): boolean => {
    const line = lines[index].trimEnd();
    if (index === 0 || line !== expected) return false;
    const start = lineStartOffset(index);
    const indent = indentOf(line);
    for (let i = indent.length; i < line.length; i++) {
      if (!(line[i] in PAIRS)) continue; // the trailing ; or ,
      const offset = start + i;
      // text of a string or a comment is not a closer at all
      if (!inCode.has(offset) || mismatched.has(offset)) return false;
      const opener = openerOf.get(offset);
      // no opener: it was opened above the prompt window, or is one too many
      if (opener === undefined) continue;
      if (opener >= prefix.length) return false; // the completion opened it: required
      if (lineIndentAt(opener) !== indent) return false;
    }
    return true;
  };

  for (let k = Math.min(following.length, filled.length - 1); k >= 1; k--) {
    const tail = filled.slice(-k);
    if (tail.every((l, i) => isDuplicate(l.index, following[i]))) {
      return lines.slice(0, tail[0].index).join("\n").replace(/\s+$/, "");
    }
  }
  return completion;
}

/**
 * Control tokens of the common FIM and chat formats. Their appearance means the model ran past the
 * end of the completion, so the text is cut at the first one (never mid-word: only these exact
 * strings are recognised).
 */
const SPECIAL_TOKENS = [
  "<|endoftext|>",
  "<|im_start|>",
  "<|im_end|>",
  "<|fim_prefix|>",
  "<|fim_middle|>",
  "<|fim_suffix|>",
  "<|fim_pad|>",
  "<|file_sep|>",
  "<|repo_name|>",
  "<|eot_id|>",
  "<fim_prefix>",
  "<fim_middle>",
  "<fim_suffix>",
  "<fim_pad>",
  "<file_sep>",
  "<|file_separator|>",
];

export function stripSpecialTokens(completion: string): string {
  let cut = completion.length;
  for (const token of SPECIAL_TOKENS) {
    const at = completion.indexOf(token);
    if (at >= 0 && at < cut) cut = at;
  }
  return cut === completion.length ? completion : completion.slice(0, cut);
}

/**
 * The model began its answer with the line the cursor is already on. Only removed when that line
 * has at least this many non-blank characters, so short or common starts are never touched.
 */
const MIN_REPEATED_LINE_CHARS = 8;
export function removeRepeatedLinePrefix(
  completion: string,
  prefix: string,
): string {
  const lineStart = prefix.lastIndexOf("\n") + 1;
  const currentLine = prefix.slice(lineStart);
  if (
    currentLine.trim().length >= MIN_REPEATED_LINE_CHARS &&
    completion.startsWith(currentLine)
  ) {
    return completion.slice(currentLine.length);
  }
  return completion;
}

export type DiscardReason =
  | "blank"
  | "only-whitespace"
  | "repeats-line-above"
  | "extreme-repetition"
  | "empty-after-cleanup";

export interface PostprocessResult {
  completion?: string;
  discarded?: DiscardReason;
  /** What was cleaned up, for the inspector. */
  changes: string[];
}

export function postprocessCompletion(args: {
  completion: string;
  llm: ILLM;
  prefix: string;
  suffix: string;
  filepath?: string;
}): string | undefined {
  return postprocessCompletionDetailed(args).completion;
}

export function postprocessCompletionDetailed({
  completion,
  llm,
  prefix,
  suffix,
  filepath,
}: {
  completion: string;
  llm: ILLM;
  prefix: string;
  suffix: string;
  filepath?: string;
}): PostprocessResult {
  const changes: string[] = [];
  const discard = (discarded: DiscardReason): PostprocessResult => ({
    discarded,
    changes,
  });

  // control tokens the stop sequences did not catch
  const withoutTokens = stripSpecialTokens(completion);
  if (withoutTokens !== completion) {
    completion = withoutTokens;
    changes.push("special-token");
  }

  // Don't return empty
  if (isBlank(completion)) {
    return discard("blank");
  }

  // Don't return whitespace
  if (isOnlyWhitespace(completion)) {
    return discard("only-whitespace");
  }

  // Dont return if it's just a repeat of the line above
  if (rewritesLineAbove(completion, prefix)) {
    return discard("repeats-line-above");
  }

  // Filter out repetitions of many lines in a row
  if (isExtremeRepetition(completion)) {
    return discard("extreme-repetition");
  }

  // The model started over from the beginning of the current line
  const withoutRepeat = removeRepeatedLinePrefix(completion, prefix);
  if (withoutRepeat !== completion) {
    completion = withoutRepeat;
    changes.push("repeated-line-prefix");
  }

  if (llm.model.includes("codestral")) {
    // Codestral sometimes starts with an extra space
    if (completion[0] === " " && completion[1] !== " ") {
      if (prefix.endsWith(" ") && suffix.startsWith("\n")) {
        completion = completion.slice(1);
      }
    }

    // When there is no suffix, Codestral tends to begin with a new line
    // We do this to avoid double new lines
    if (
      suffix.length === 0 &&
      prefix.endsWith("\n\n") &&
      completion.startsWith("\n")
    ) {
      // Remove a single leading \n from the completion
      completion = completion.slice(1);
    }
  }

  if (llm.model.includes("qwen3")) {
    // Qwen3 always starts from special thinking markers, and we don't want them to output these contents
    // Remove all content from "
    completion = completion.replace(/<think>.*?<\/think>/s, "");
    completion = completion.replace(/<\/think>/, "");

    // Remove any number of newline characters at the beginning and end
    completion = completion.replace(/^\n+|\n+$/g, "");
  }

  if (llm.model.includes("granite")) {
    // Granite tends to repeat the start of the line in the completion output
    let prefixEnd = prefix.split("\n").pop();
    if (prefixEnd) {
      if (completion.startsWith(prefixEnd)) {
        completion = completion.slice(prefixEnd.length);
      } else {
        const trimmedPrefix = prefixEnd.trim();
        const lastWord = trimmedPrefix.split(/\s+/).pop();
        if (lastWord && completion.startsWith(lastWord)) {
          completion = completion.slice(lastWord.length);
        } else if (completion.startsWith(trimmedPrefix)) {
          completion = completion.slice(trimmedPrefix.length);
        }
      }
    }
  }

  // // If completion starts with multiple whitespaces, but the cursor is at the end of the line
  // // then it should probably be on a new line
  if (
    llm.model.includes("mercury") &&
    (completion.startsWith("  ") || completion.startsWith("\t")) &&
    !prefix.endsWith("\n") &&
    (suffix.startsWith("\n") || suffix.trim().length === 0)
  ) {
    completion = "\n" + completion;
  }

  if (
    (llm.model.includes("gemini") || llm.model.includes("gemma")) &&
    completion.endsWith("<|file_separator|>")
  ) {
    // "<|file_separator|>" is 18 characters long
    completion = completion.slice(0, -18);
  }

  // If prefix ends with space and so does completion, then remove the space from completion

  if (prefix.endsWith(" ") && completion.startsWith(" ")) {
    completion = completion.slice(1);
  }

  // Remove markdown code block delimiters
  const unfenced = removeBackticks(completion);
  if (unfenced !== completion) changes.push("code-fence");
  completion = unfenced;

  const trimmed = trimDuplicateClosers(completion, suffix, prefix, filepath);
  if (trimmed !== completion) changes.push("duplicate-closer");
  completion = trimmed;
  if (isBlank(completion)) {
    return discard("empty-after-cleanup");
  }

  return { completion, changes };
}
