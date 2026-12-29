import { ContextItem, ToolExtras } from "../..";
import type { ContextBudget } from "../../util/contextBudget";
import { shortVersion } from "../../util/textHash";
import { estimateTokens } from "../../util/tokenEstimate";
import { getUriPathBasename } from "../../util/uri";
import { FileRows, loadIndex, Row, rowsOf, showRow } from "./outlineRows";

/**
 * What a read of a file returns that is too long to go into a request as a whole: what is in it
 * and where, and how to get a part of it.
 */

interface LoadedFile {
  uri: string;
  displayPath: string;
  content: string;
  lines: string[];
}

/** Share of a result that the rows may take, so that reading a part still pays. */
const ROWS_SHARE = 0.6;
const MAX_IMPORTS = 12;

/** Entries without others inside that can be read at once. */
const readable = (rows: Row[], lines: string[], budget: ContextBudget) =>
  rows.filter(
    (r, i) =>
      !(rows[i + 1]?.start <= r.end) &&
      r.end - r.start < budget.rangeLines * 1.5 &&
      estimateTokens(lines.slice(r.start - 1, r.end).join("\n")) <
        budget.result,
  );

/**
 * Whether the rows lead anywhere: most of the file has to be in entries that can be read at once.
 * One function or one object over hundreds of lines is better served by its first lines.
 */
function leads(rows: Row[], lines: string[], budget: ContextBudget): boolean {
  const covered = readable(rows, lines, budget).reduce(
    (n, r) => n + r.end - r.start + 1,
    0,
  );
  return covered >= lines.length * 0.4;
}

/** Rows within the budget: where all of them are too many, the deepest are counted instead. */
export function fitRows(
  rows: Row[],
  maxTokens: number,
): { text: string; shown: number } {
  const size = (r: Row[]) =>
    estimateTokens(r.map((x) => showRow(x)).join("\n"));
  let depth = Math.max(0, ...rows.map((r) => r.depth));
  let kept = rows;
  while (depth > 0 && size(kept) > maxTokens) {
    depth--;
    kept = rows.filter((r) => r.depth <= depth);
  }
  const out: string[] = [];
  let used = 0;
  let shown = 0;
  for (const [i, r] of kept.entries()) {
    const next = rows.indexOf(kept[i + 1] as Row);
    const inside = (next < 0 ? rows.length : next) - rows.indexOf(r) - 1;
    const text = `${showRow(r)}${inside > 0 ? ` (${inside} more inside)` : ""}`;
    used += estimateTokens(`${text}\n`);
    if (out.length > 0 && used > maxTokens) break;
    out.push(text);
    shown++;
  }
  return { text: out.join("\n"), shown };
}

export async function largeFileOutline(
  extras: ToolExtras,
  file: LoadedFile,
  tokens: number,
  budget: ContextBudget,
): Promise<ContextItem | undefined> {
  let found: FileRows & { imports: string[]; notes: string[] };
  try {
    const indexed = await loadIndex(extras.ide, file.uri, file.content);
    found = {
      ...rowsOf(indexed, file.displayPath),
      imports: [
        ...new Set(
          (indexed.index.imports ?? [])
            .filter((i) => !i.reexport)
            .map((i) => i.module),
        ),
      ],
      notes: indexed.index.diagnostics.slice(0, 2),
    };
  } catch {
    return undefined; // no outline: the lines as far as they fit
  }
  if (!leads(found.rows, file.lines, budget)) return undefined;
  const { text, shown } = fitRows(
    found.rows,
    Math.round(budget.result * ROWS_SHARE),
  );
  const all = found.rows.length;
  const complete = found.coverage === "complete";
  const first = readable(found.rows, file.lines, budget)[0];
  return {
    name: getUriPathBasename(file.uri),
    description: `Outline of ${file.displayPath}`,
    content: [
      `${file.displayPath}: ${file.lines.length} lines, about ${tokens} tokens (estimated), version ${shortVersion(file.content)}. Too long to return as a whole (limit ${budget.wholeFile}), so this is its outline.`,
      `Outline: ${complete ? "complete" : `PARTIAL, there may be more in the file${found.source ? ` (${found.source})` : found.notes.length ? ` (${found.notes.join("; ")})` : ""}`}. Format: start-end kind name`,
      ...(found.imports.length
        ? [
            `Imports: ${found.imports.slice(0, MAX_IMPORTS).join(", ")}${found.imports.length > MAX_IMPORTS ? ", …" : ""}`,
          ]
        : []),
      text,
      ...(shown < all
        ? [
            `[${shown} of ${all} entries; file_outline query="name" finds the others]`,
          ]
        : []),
      `Read the part you need: read_file with startLine and endLine${first ? ` (startLine=${first.start}, endLine=${first.end} for the first of them)` : ""}, up to about ${budget.rangeLines} lines at once, or read_symbol with a name from above.`,
    ].join("\n"),
    uri: { type: "file", value: file.uri },
  };
}

/** A range may grow by so many lines to take in the rest of the block it cuts through. */
const MARGIN = { before: 6, after: 12 };

/**
 * A range that starts a few lines into a function or ends a few lines before its end is widened to
 * the edge of it: half a function is mostly followed by a call for the other half.
 */
export async function toBlockEdges(
  extras: ToolExtras,
  file: LoadedFile,
  from: number,
  to: number,
): Promise<{ from: number; to: number }> {
  if (from <= 1 && to >= file.lines.length) return { from, to };
  let rows: Row[];
  try {
    rows = rowsOf(
      await loadIndex(extras.ide, file.uri, file.content),
      file.displayPath,
    ).rows;
  } catch {
    return { from, to };
  }
  let a = from;
  let b = to;
  for (const r of rows) {
    if (r.start < from && from <= r.end && from - r.start <= MARGIN.before)
      a = Math.min(a, r.start);
    if (r.start <= to && to < r.end && r.end - to <= MARGIN.after)
      b = Math.max(b, r.end);
  }
  return { from: a, to: Math.min(b, file.lines.length) };
}
