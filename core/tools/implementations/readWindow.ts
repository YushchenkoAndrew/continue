import { ContextItem, ToolExtras } from "../..";
import { throwIfFileIsSecurityConcern } from "../../indexing/ignore";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { resolveInputPath } from "../../util/pathResolver";
import { shortVersion } from "../../util/textHash";
import { estimateTokens } from "../../util/tokenEstimate";
import { getUriPathBasename } from "../../util/uri";
import { readText } from "./readText";
import { largeFileOutline, toBlockEdges } from "./largeFile";
import {
  budgetOf,
  buildContinuationNote,
  formatNumberedLines,
  readTokens,
  splitLines,
  takeLinesWithin,
} from "./readBudget";

/**
 * Shared implementation for read_file / read_file_range. A file that fits the budget is returned
 * as it is; of a larger one the outline, from which the model asks for the lines it needs. A range
 * is returned with its lines numbered, as far as the budget goes, and says where to go on.
 */
export async function readWindowedFile(
  filepath: string,
  extras: ToolExtras,
  startLine?: number,
  endLine?: number,
  /** The range is a block already, it does not grow. */
  exact = false,
): Promise<ContextItem[]> {
  const from = startLine ?? 1;
  if (from < 1 || (endLine !== undefined && endLine < from)) {
    throw new ContinueError(
      ContinueErrorReason.InvalidLineNumber,
      `Invalid range: startLine=${from}${endLine !== undefined ? `, endLine=${endLine}` : ""}. Lines are 1-based and endLine must be >= startLine.`,
    );
  }

  const resolved = await resolveInputPath(extras.ide, filepath);
  if (!resolved) {
    throw new ContinueError(
      ContinueErrorReason.FileNotFound,
      `File "${filepath}" does not exist or is not accessible. Check the path and try again.`,
    );
  }
  throwIfFileIsSecurityConcern(resolved.displayPath);

  const content = await readText(
    extras.ide,
    resolved.uri,
    resolved.displayPath,
  );
  const lines = splitLines(content);
  const total = lines.length;
  const budget = budgetOf(extras);
  const bounded = budget.on("results");
  const file = { ...resolved, content, lines };

  // `startLine: 1` without an end asks for all of it, too
  if (bounded && from === 1 && endLine === undefined) {
    const tokens = estimateTokens(formatNumberedLines(lines, 1));
    if (tokens > budget.wholeFile) {
      const outline = await largeFileOutline(extras, file, tokens, budget);
      if (outline) return [outline];
    }
  }

  const asked =
    bounded && !exact && endLine !== undefined
      ? await toBlockEdges(extras, file, from, Math.min(endLine, total))
      : { from, to: endLine };
  const window = takeLinesWithin(
    lines,
    asked.from,
    readTokens(extras),
    asked.to,
  );
  const note = buildContinuationNote({
    displayPath: resolved.displayPath,
    window,
    totalLines: total,
    requestedEnd: asked.to,
    version: shortVersion(content),
  });

  const body =
    window.lines.length > 0
      ? formatNumberedLines(window.lines, window.startLine)
      : "";

  return [
    {
      name: getUriPathBasename(resolved.uri),
      description: `${resolved.displayPath} (lines ${window.startLine}-${window.endLine})`,
      content: body ? `${body}\n${note}` : note,
      uri: { type: "file", value: resolved.uri },
    },
  ];
}
