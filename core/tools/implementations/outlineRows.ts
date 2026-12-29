import {
  IndexedFile,
  symbolIndex as service,
} from "../symbols/SymbolIndexService";
import { outlineRows, OutlineRow } from "../symbols/resolve";
import { Row, testRows } from "../../util/testRows";
import { buildOutline } from "./outlineCore";

/**
 * The rows of an outline as the model gets them, for file_outline and for the answer to a read of
 * a file that is too long. Declarations come from the symbol index; groups of tests, which are
 * calls and no declarations, and files no provider knows are read from the text itself.
 */
export type { Row };

const SHOWN_DETAILS = new Set([
  "getter",
  "setter",
  "abstract",
  "parameter property",
  "arrow-function property",
  "overload signature",
  "property",
]);

function symbolRow({ node, declarations, depth }: OutlineRow): Row {
  const first = declarations[0];
  const last = declarations[declarations.length - 1];
  const extra: string[] = [];
  if (declarations.length > 1)
    extra.push(`${declarations.length} declarations`);
  else if (node.detail && SHOWN_DETAILS.has(node.detail))
    extra.push(node.detail);
  return {
    start: Math.min(first.range.startLine, last.range.startLine) + 1,
    end: Math.max(first.range.endLine, last.range.endLine) + 1,
    depth,
    kind: node.kind,
    name: node.qualifiedName,
    text: `${node.kind} ${node.name}${extra.length ? ` (${extra.join(", ")})` : ""}`,
  };
}

const TEST_FILE =
  /(\.|_|-)(test|spec)\.[a-z]+$|(^|\/)(tests?|__tests__|spec)\//i;

export interface FileRows {
  rows: Row[];
  /** complete: every provider that knows the language agreed on all of the file. */
  coverage: "complete" | "partial" | "none";
  /** Where the rows are from, where that matters. */
  source?: string;
}

export function rowsOf(file: IndexedFile, path: string): FileRows {
  const { index, lines } = file;
  const known = index.status !== "unsupported" && index.status !== "error";
  let rows = known ? outlineRows(index).map(symbolRow) : [];
  let coverage: FileRows["coverage"] = !known
    ? "none"
    : index.status === "partial"
      ? "partial"
      : "complete";
  let source: string | undefined;
  if (rows.length === 0 && coverage !== "complete") {
    const byText = buildOutline(lines.join("\n"), path);
    if (byText.length > 0) {
      rows = byText.map((e) => ({
        start: e.startLine,
        end: e.endLine,
        depth: e.depth,
        kind: e.kind,
        name: e.name,
        text: `${e.kind} ${e.name}`,
      }));
      coverage = "partial";
      source = "read from the text by patterns";
    }
  }
  if (rows.length === 0 && /\.(md|mdx|markdown|rst)$/i.test(path)) {
    rows = headings(lines);
    if (rows.length > 0) coverage = "complete";
  }
  if (TEST_FILE.test(path)) {
    const tests = testRows(lines);
    if (tests.length > 0) {
      // a provider that lists them as well calls them "describe('…') callback"
      const starts = new Set(tests.map((t) => t.start));
      rows = [...rows.filter((r) => !starts.has(r.start)), ...tests].sort(
        (a, b) => a.start - b.start || b.end - a.end,
      );
      if (coverage === "none") coverage = "partial";
    }
  }
  // a line end at the end of the file is no line of its own
  const total = lines.length - (lines[lines.length - 1] === "" ? 1 : 0);
  return {
    rows: rows.map((r) => (r.end > total ? { ...r, end: total } : r)),
    coverage,
    source,
  };
}

function headings(lines: string[]): Row[] {
  const rows: Row[] = [];
  let fence = false;
  for (const [i, l] of lines.entries()) {
    if (/^\s*(```|~~~)/.test(l)) fence = !fence;
    const m = fence ? null : /^(#{1,6})\s+(.*)$/.exec(l);
    if (!m) continue;
    const depth = m[1].length - 1;
    for (let k = rows.length - 1; k >= 0; k--)
      if (rows[k].end === lines.length && rows[k].depth >= depth)
        rows[k].end = i;
    rows.push({
      start: i + 1,
      end: lines.length,
      depth,
      kind: "section",
      name: m[2],
      text: `section ${m[2].slice(0, 100)}`,
    });
  }
  return rows;
}

export const showRow = (r: Row, flat = false) =>
  `${flat ? "" : "  ".repeat(Math.min(r.depth, 4))}${r.start}-${r.end} ${flat ? `${r.kind} ${r.name}` : r.text}`;

export const loadIndex = (
  ide: Parameters<typeof service.load>[0],
  uri: string,
  content: string,
) => service.load(ide, uri, content);
