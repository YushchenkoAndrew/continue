import { diffArrays } from "diff";
import { EditOperation } from "../../tools/definitions/multiEdit";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { replaceBlock } from "../applyPatch/applyPatch";
import { closest, Lines, numbered, telling } from "../applyPatch/locate";
import { SearchMatchResult, findSearchMatches } from "./findSearchMatch";

/**
 * Get the leading whitespace of the first non-empty line in a string.
 */
function getLeadingIndent(text: string): string {
  const lines = text.split("\n");
  for (const line of lines) {
    if (line.trim().length > 0) {
      const match = line.match(/^(\s*)/);
      return match ? match[1] : "";
    }
  }
  return "";
}

/**
 * Get the indentation of the file line containing a given character position.
 */
function getLineIndentAtPosition(
  fileContent: string,
  position: number,
): string {
  const lineStart = fileContent.lastIndexOf("\n", position - 1) + 1;
  const lineEnd = fileContent.indexOf("\n", lineStart);
  const line = fileContent.substring(
    lineStart,
    lineEnd === -1 ? fileContent.length : lineEnd,
  );
  const match = line.match(/^(\s*)/);
  return match ? match[1] : "";
}

/**
 * When a fuzzy match strategy (trimmedMatch, whitespaceIgnoredMatch, etc.)
 * finds a match, the indentation of the matched region in the file may
 * differ from the indentation in the search string provided by the LLM.
 * This function adjusts newString so its indentation is relative to the
 * actual matched text in the file rather than the LLM-provided oldString.
 */
function adjustReplacementIndentation(
  fileContent: string,
  match: SearchMatchResult,
  oldString: string,
  newString: string,
): string {
  if (
    match.strategyName === "exactMatch" ||
    match.strategyName === "emptySearch"
  ) {
    return newString;
  }

  const matchedIndent = getLineIndentAtPosition(fileContent, match.startIndex);
  const oldIndent = getLeadingIndent(oldString);

  if (matchedIndent === oldIndent) {
    return newString;
  }

  const lines = newString.split("\n");
  const adjusted = lines.map((line, index) => {
    if (line.trim().length === 0) {
      return line;
    }
    if (index === 0) {
      // First line: the file content before startIndex already provides
      // indentation, so strip the old indent rather than adding new
      if (oldIndent && line.startsWith(oldIndent)) {
        return line.slice(oldIndent.length);
      }
      return line;
    }
    // Subsequent lines: replace oldIndent prefix with matchedIndent
    if (line.startsWith(oldIndent)) {
      return matchedIndent + line.slice(oldIndent.length);
    }
    return line;
  });
  return adjusted.join("\n");
}

/** The edit is in the file already: nothing to do, which is neither a success nor a mistake. */
class AlreadyThere extends ContinueError {
  constructor(message: string) {
    super(ContinueErrorReason.FindAndReplaceIdenticalOldAndNewStrings, message);
  }
}

const lineAt = (content: string, index: number) =>
  content.slice(0, index).split("\n").length;

const quote = (s: string) => {
  const one = s.trim().split("\n")[0];
  return `"${one.length > 80 ? `${one.slice(0, 80)}…` : one}"${
    s.trim().includes("\n") ? ` (${s.trim().split("\n").length} lines)` : ""
  }`;
};

function exactPlaces(content: string, text: string): number[] {
  const at: number[] = [];
  for (let i = content.indexOf(text); i !== -1;) {
    at.push(i);
    i = content.indexOf(text, i + text.length);
  }
  return at;
}

function severalPlaces(
  content: string,
  oldString: string,
  lines: number[],
  label: string,
): ContinueError {
  const text = content.split(/\r?\n/);
  const shown = [...new Set(lines)].slice(0, 3);
  return new ContinueError(
    ContinueErrorReason.FindAndReplaceMultipleOccurrences,
    `${label}${quote(oldString)} is in the file ${lines.length} times, at lines ${lines.slice(0, 8).join(", ")}. Put more of the lines around the one you mean into old_string and new_string, or set replace_all to change all of them.\n${shown
      .map((l) =>
        numbered(text, Math.max(1, l - 2), Math.min(text.length, l + 2)),
      )
      .join("\n...\n")}`,
  );
}

function notThere(
  content: string,
  oldString: string,
  label: string,
): ContinueError {
  const near = closest(
    new Lines(content.split(/\r?\n/)),
    oldString.split(/\r?\n/),
  );
  return new ContinueError(
    ContinueErrorReason.FindAndReplaceOldStringNotFound,
    `${label}old_string ${quote(oldString)} is not in the file.\n${
      near
        ? `${near}\nCopy old_string from these lines, without the line numbers.`
        : "Nothing in the file looks like it. Read the file before you change it."
    }`,
  );
}

/** Loosely matched text must be whole words: "foo" with other spaces around is not in "foobar". */
function wholeWords(content: string, m: SearchMatchResult): boolean {
  const word = /[\p{L}\p{N}_$]/u;
  const cut = (a: string | undefined, b: string | undefined) =>
    !!a && !!b && word.test(a) && word.test(b);
  return (
    !cut(content[m.startIndex - 1], content[m.startIndex]) &&
    !cut(content[m.endIndex - 1], content[m.endIndex])
  );
}

/** `text` with the line breaks its unchanged lines have in `original`; new lines as those above. */
function withLineBreaksOf(original: string, text: string): string {
  const breaks = (original.match(/\r?\n/g) ?? []) as string[];
  const out: string[] = [];
  let at = 0;
  let last = breaks[0];
  const lines = text.split("\n");
  for (const part of diffArrays(original.split(/\r?\n/), lines)) {
    for (const line of part.value) {
      if (!part.added) last = breaks[at++] ?? last;
      if (!part.removed)
        out.push(line, out.length / 2 < lines.length - 1 ? last : "");
    }
  }
  return out.join("");
}

export function executeFindAndReplace(
  fileContent: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
  editIndex = 0,
  editCount = 1,
): string {
  const label = editCount > 1 ? `Edit ${editIndex + 1} of ${editCount}: ` : "";
  if (oldString === "") return newString + fileContent;
  if (/\r\n/.test(fileContent) && /(?:^|[^\r])\n/.test(fileContent)) {
    // Both kinds of line break: nobody sees which line has which, so two lines that differ in
    // nothing else are the same text. It is changed without them, and every line gets its own back.
    return withLineBreaksOf(
      fileContent,
      executeFindAndReplace(
        fileContent.replace(/\r\n/g, "\n"),
        oldString.replace(/\r\n/g, "\n"),
        newString.replace(/\r\n/g, "\n"),
        replaceAll,
        editIndex,
        editCount,
      ),
    );
  }

  // the line endings of the file, whatever the model wrote
  const crlf = /\r\n/.test(fileContent) && !/[^\r]\n/.test(fileContent);
  const inFile = (s: string) => {
    const lf = s.replace(/\r\n/g, "\n");
    return crlf ? lf.replace(/\n/g, "\r\n") : lf;
  };
  const literal =
    !fileContent.includes(inFile(oldString)) && fileContent.includes(oldString);
  const before = literal ? oldString : inFile(oldString);
  // found with the line breaks it was written with, it is replaced with those
  const after = literal ? newString : inFile(newString);

  const offset = after.indexOf(before);
  const isDone = (at: number) =>
    offset !== -1 &&
    telling(after) &&
    at >= offset &&
    fileContent.startsWith(after, at - offset);

  const places = exactPlaces(fileContent, before);
  if (places.length > 1 && !replaceAll) {
    throw severalPlaces(
      fileContent,
      oldString,
      places.map((p) => lineAt(fileContent, p)),
      label,
    );
  }
  const open = places.filter((p) => !isDone(p));
  if (places.length > 0 && open.length === 0) {
    throw new AlreadyThere(
      `${label}the file already has new_string at line ${lineAt(fileContent, places[0])}, nothing is left to change. Go on with the next step.`,
    );
  }
  if (open.length > 0) {
    let out = "";
    let from = 0;
    for (const p of open) {
      out += fileContent.slice(from, p) + after;
      from = p + before.length;
    }
    return out + fileContent.slice(from);
  }

  // Not there to the letter. Whole lines first, then a part of a line.
  if (before.trim()) {
    const block = replaceBlock(fileContent, before, after, replaceAll);
    if (block.kind === "done" && block.content !== fileContent) {
      return block.content;
    }
    if (block.kind === "several") {
      throw severalPlaces(fileContent, oldString, block.lines, label);
    }
    if (telling(after) && after.trim().length >= 8) {
      const done = fileContent.indexOf(after.trim());
      if (done !== -1) {
        throw new AlreadyThere(
          `${label}old_string ${quote(oldString)} is not in the file, and new_string is there already at line ${lineAt(fileContent, done)}. If this is the change you wanted, it is done: go on with the next step.`,
        );
      }
    }
    if (!replaceAll) {
      const matches = findSearchMatches(fileContent, before).filter((m) =>
        wholeWords(fileContent, m),
      );
      if (matches.length > 1) {
        throw severalPlaces(
          fileContent,
          oldString,
          matches.map((m) => lineAt(fileContent, m.startIndex)),
          label,
        );
      }
      if (matches.length === 1) {
        const [match] = matches;
        // Another case is another name. The new text has the names as the model remembers them, so
        // it would rename what is there.
        if (match.strategyName === "caseInsensitiveMatch") {
          const at = lineAt(fileContent, match.startIndex);
          const to = lineAt(fileContent, match.endIndex);
          throw new ContinueError(
            ContinueErrorReason.FindAndReplaceOldStringNotFound,
            `${label}old_string ${quote(oldString)} is in the file only with other upper and lower case letters. The file has:\n${numbered(fileContent.split(/\r?\n/), at, to)}\nCopy old_string from there, and check the names in new_string.`,
          );
        }
        // the match is without the blanks at the end of old_string, so they are not written either
        const inner = /\s$/.test(before) ? after.trimEnd() : after;
        return (
          fileContent.slice(0, match.startIndex) +
          adjustReplacementIndentation(fileContent, match, before, inner) +
          fileContent.slice(match.endIndex)
        );
      }
    }
  }
  throw notThere(fileContent, oldString, label);
}

/** All edits in their order, or none; the error names every edit that does not fit. */
export function executeMultiFindAndReplace(
  fileContent: string,
  edits: EditOperation[],
): string {
  let result = fileContent;
  const failed: ContinueError[] = [];
  const done: AlreadyThere[] = [];

  edits.forEach((edit, i) => {
    try {
      result = executeFindAndReplace(
        result,
        edit.old_string,
        edit.new_string,
        edit.replace_all ?? false,
        i,
        edits.length,
      );
    } catch (e) {
      if (e instanceof AlreadyThere) done.push(e);
      else if (!(e instanceof ContinueError)) throw e;
      else if (
        e.reason === ContinueErrorReason.FindAndReplaceOldStringNotFound &&
        result !== fileContent &&
        fileContent.includes(edit.old_string)
      ) {
        failed.push(
          new ContinueError(
            e.reason,
            `Edit ${i + 1} of ${edits.length}: an edit before it in this call changed the text it looks for. Put both into one edit.`,
          ),
        );
      } else failed.push(e);
    }
  });

  if (failed.length > 0) {
    throw new ContinueError(
      failed[0].reason,
      [
        "Nothing was changed.",
        ...failed.slice(0, 4).map((e) => e.message),
        ...(failed.length < edits.length
          ? [
              "The other edits fit. Send all of them again in one call with this corrected.",
            ]
          : []),
      ].join("\n"),
    );
  }
  if (done.length === edits.length) throw done[0];
  return result;
}
