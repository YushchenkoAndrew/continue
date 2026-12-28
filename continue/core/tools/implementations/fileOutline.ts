import { ToolImpl } from ".";
import { ToolExtras } from "../..";
import { throwIfFileIsSecurityConcern } from "../../indexing/ignore";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { resolveInputPath } from "../../util/pathResolver";
import { getUriPathBasename } from "../../util/uri";
import { getStringArg } from "../parseArgs";
import {
  blockAt,
  searchableName,
  searchSource,
  SourceHit,
} from "../symbols/recover";
import {
  coverageOf,
  lineList,
  notFoundReport,
  providerLabel,
  statusOfMissing,
} from "../symbols/report";
import {
  extentOf,
  outlineRows,
  OutlineRow,
  resolveSymbol,
  SymbolMatch,
} from "../symbols/resolve";
import { IndexedFile, symbolIndex } from "../symbols/SymbolIndexService";
import { SymbolIndex } from "../symbols/types";
import {
  buildContinuationNote,
  formatNumberedLines,
  readBudgetChars,
  splitLines,
  takeLineWindow,
} from "./readBudget";
import { BuiltInToolNames } from "../builtIn";
import { readFileImpl } from "./readFile";

/**
 * file_outline and read_symbol are two views of the same SymbolIndex (core/tools/symbols), so
 * they cannot disagree about whether a symbol exists or where it is.
 *
 * read_symbol is file-local: it returns declarations of the file it is given. A name the file
 * only imports is reported as imported (with the module and the exact find_definition call that
 * resolves it); semantic cross-file resolution is the language server's job, not a text search.
 *
 * A name the index does not have is not the end of the lookup: the text of the file settles whether
 * it is there, and the lines around it are read with read_file as part of the same call. The model
 * gets the source, not an instruction to go and read it.
 */

const DOC_COMMENT_MAX_LINES = 40;

async function loadFile(
  filepath: string,
  extras: ToolExtras,
): Promise<{
  resolved: { uri: string; displayPath: string };
  file: IndexedFile;
}> {
  const resolved = await resolveInputPath(extras.ide, filepath);
  if (!resolved) {
    throw new ContinueError(
      ContinueErrorReason.FileNotFound,
      `File "${filepath}" does not exist or is not accessible. Check the path and try again.`,
    );
  }
  throwIfFileIsSecurityConcern(resolved.displayPath);
  let content: string;
  try {
    content = await extras.ide.readFile(resolved.uri);
  } catch (e) {
    symbolIndex.invalidate(resolved.uri);
    throw new ContinueError(
      ContinueErrorReason.FileNotFound,
      `File "${resolved.displayPath}" could not be read: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const file = await symbolIndex.load(extras.ide, resolved.uri, content);
  return { resolved, file };
}

// ---------------------------------------------------------------------------------------------
// file_outline
// ---------------------------------------------------------------------------------------------

const SHOWN_DETAILS = new Set([
  "getter",
  "setter",
  "abstract",
  "parameter property",
  "arrow-function property",
  "overload signature",
  "property",
]);

function rowText(row: OutlineRow, qualified: boolean): string {
  const { node, declarations } = row;
  const first = declarations[0];
  const last = declarations[declarations.length - 1];
  const start = Math.min(first.range.startLine, last.range.startLine) + 1;
  const end = Math.max(first.range.endLine, last.range.endLine) + 1;
  const indent = qualified ? "" : "  ".repeat(Math.min(row.depth, 4));
  const extra: string[] = [];
  if (declarations.length > 1)
    extra.push(`${declarations.length} declarations`);
  else if (node.detail && SHOWN_DETAILS.has(node.detail))
    extra.push(node.detail);
  return `${indent}${start}-${end} ${node.kind} ${qualified ? node.qualifiedName : node.name}${extra.length ? ` (${extra.join(", ")})` : ""}`;
}

function extractionNotes(file: IndexedFile): string[] {
  const { index } = file;
  const notes: string[] = [];
  if (index.status === "unsupported" || index.status === "error") {
    notes.push(
      `[no symbols could be extracted: ${index.diagnostics.join("; ") || "unsupported file type"}]`,
    );
  } else if (index.status === "partial") {
    notes.push(
      `[INCOMPLETE (${providerLabel(index)}): symbols may be missing. ${index.diagnostics.slice(0, 4).join("; ")}]`,
    );
  }
  // Providers disagreed or one was missing: say what happened; the outline already includes both.
  for (const n of index.notes.slice(0, 3)) notes.push(`[${n}]`);
  const { lsp, ast } = index.providers;
  if (
    index.status !== "unsupported" &&
    index.status !== "error" &&
    (lsp.state === "unavailable" || ast.state === "unavailable")
  ) {
    const missing =
      lsp.state === "unavailable"
        ? `language server (${lsp.reason ?? "no answer"})`
        : `syntax tree (${ast.reason ?? "no answer"})`;
    notes.push(`[not cross-checked: ${missing} unavailable]`);
  }
  return notes;
}

export const fileOutlineImpl: ToolImpl = async (args, extras) => {
  const filepath = getStringArg(args, "filepath");
  const query = typeof args?.query === "string" ? args.query.trim() : "";
  const offsetArg =
    typeof args?.offset === "number" ? Math.max(0, Math.trunc(args.offset)) : 0;
  const { resolved, file } = await loadFile(filepath, extras);
  const total = splitLines(file.content).length;
  const notes = extractionNotes(file);

  let rows = outlineRows(file.index);
  if (query) {
    const q = query.toLowerCase();
    rows = rows.filter((r) => r.node.qualifiedName.toLowerCase().includes(q));
  }

  const budget = Math.floor(
    readBudgetChars(extras.config.selectedModelByRole.chat?.contextLength) / 2,
  );
  const shown: string[] = [];
  let used = 0;
  let next = offsetArg;
  for (; next < rows.length; next++) {
    const text = rowText(rows[next], !!query);
    if (shown.length > 0 && used + text.length + 1 > budget) break;
    shown.push(text);
    used += text.length + 1;
  }

  let body: string;
  if (shown.length > 0) {
    body = shown.join("\n");
    if (next < rows.length) {
      body += `\n[showing ${offsetArg + 1}-${next} of ${rows.length} entries; pass offset=${next} for more${query ? "" : ', or query="name" to filter'}]`;
    } else if (offsetArg > 0) {
      body += `\n[showing ${offsetArg + 1}-${next} of ${rows.length} entries]`;
    }
  } else if (offsetArg > 0 && rows.length > 0) {
    body = `(offset ${offsetArg} is past the last of ${rows.length} entries)`;
  } else if (query && outlineRows(file.index).length > 0) {
    body = `(no symbol name contains "${query}")`;
  } else if (
    file.index.status === "unsupported" ||
    file.index.status === "error"
  ) {
    body = "(unknown: use read_file with startLine/endLine)";
  } else if (file.content.trim() === "") {
    body = "(the file is empty)";
  } else if (file.index.status === "partial") {
    body =
      "(no declarations were extracted, but extraction was incomplete; use read_file with startLine/endLine)";
  } else {
    body =
      "(the file parses cleanly and declares no classes, functions, types or other indexable symbols)";
  }

  return [
    {
      name: getUriPathBasename(resolved.uri),
      description: `Outline of ${resolved.displayPath}`,
      content: [
        `${resolved.displayPath} (${total} lines). Format: start-end kind name`,
        ...notes,
        body,
      ].join("\n"),
      uri: { type: "file", value: resolved.uri },
    },
  ];
};

// ---------------------------------------------------------------------------------------------
// read_symbol
// ---------------------------------------------------------------------------------------------

function span(m: SymbolMatch): { start: number; end: number } {
  const { startLine, endLine } = extentOf(m);
  const last = m.declarations[m.declarations.length - 1];
  // a range that ends at column 0 of a line does not include that line
  const endExclusive =
    last.range.endColumn === 0 && last.range.endLine > last.range.startLine;
  const doc = m.declarations[0].docStartLine;
  const start =
    doc !== undefined && startLine - doc <= DOC_COMMENT_MAX_LINES
      ? doc
      : startLine;
  return { start: start + 1, end: endExclusive ? endLine : endLine + 1 };
}

function describeMatch(m: SymbolMatch, i: number): string {
  const { start, end } = span(m);
  const n =
    m.declarations.length > 1 ? ` (${m.declarations.length} declarations)` : "";
  // identical qualified names (e.g. the same method in two `impl` blocks) differ by their parent
  const inside =
    m.node.parent && m.node.parent.name !== m.node.parent.scopeName
      ? ` in ${m.node.parent.name}`
      : "";
  return `#${i + 1} ${m.node.kind} ${m.node.qualifiedName}${n}${inside} lines ${start}-${end}`;
}

function render(
  file: IndexedFile,
  index: SymbolIndex,
  match: SymbolMatch,
  resolved: { uri: string; displayPath: string },
  notes: string[],
  extras: ToolExtras,
) {
  const { start, end } = span(match);
  const lines = splitLines(file.content);
  const window = takeLineWindow(
    lines,
    start,
    readBudgetChars(extras.config.selectedModelByRole.chat?.contextLength),
    end,
  );
  const footer = buildContinuationNote({
    displayPath: resolved.displayPath,
    window,
    totalLines: lines.length,
    requestedEnd: end,
  });
  if (match.declarations.length > 1) {
    notes.push(
      `[${match.declarations.length} declarations of ${match.node.qualifiedName} (overloads / accessors) at lines ${match.declarations
        .map((d) => d.range.startLine + 1)
        .join(", ")}; shown together]`,
    );
  }
  if (index.status === "partial") {
    notes.push(
      `[extraction incomplete (${index.diagnostics[0] ?? "see file_outline"}); the range may be inexact]`,
    );
  }
  if (match.node.source !== "both" && index.source === "merged") {
    notes.push(
      `[reported only by the ${match.node.source === "lsp" ? "language server" : "syntax tree"}]`,
    );
  }
  const head = notes.length ? `${notes.join("\n")}\n` : "";
  return [
    {
      name: `${match.node.qualifiedName} (${getUriPathBasename(resolved.uri)})`,
      description: `${resolved.displayPath} (lines ${window.startLine}-${window.endLine})`,
      content: `${head}${formatNumberedLines(window.lines, window.startLine)}\n${footer}`,
      uri: { type: "file" as const, value: resolved.uri },
    },
  ];
}

export const readSymbolImpl: ToolImpl = async (args, extras) => {
  const filepath = getStringArg(args, "filepath");
  const symbol = getStringArg(args, "symbol");
  const pick =
    typeof args?.index === "number" ? Math.trunc(args.index) : undefined;
  const { resolved, file } = await loadFile(filepath, extras);
  const index = file.index;
  const notes: string[] = [];
  const resolution = resolveSymbol(index, symbol, index.imports);

  if (resolution.status === "found") {
    if (resolution.note) notes.push(`[${resolution.note}]`);
    return render(file, index, resolution.match, resolved, notes, extras);
  }

  if (resolution.status === "ambiguous") {
    const matches = resolution.matches;
    if (pick !== undefined && pick >= 1 && pick <= matches.length) {
      return render(file, index, matches[pick - 1], resolved, notes, extras);
    }
    const list = matches.slice(0, 12).map(describeMatch).join("\n");
    return [
      {
        name: `${symbol} (ambiguous)`,
        description: `${resolved.displayPath}: ${matches.length} declarations named ${symbol}`,
        content:
          `"${symbol}" matches ${matches.length} declarations in ${resolved.displayPath}; none was chosen:\n${list}\n` +
          `Pass a qualified name (e.g. "${matches[0].node.qualifiedName}") or index=N to read one.`,
        uri: { type: "file" as const, value: resolved.uri },
      },
    ];
  }

  // Not in the reconciled index. Whether it is in the file is settled by the text itself.
  const first = parseFirst(symbol);
  const importedFrom = index.imports?.find(
    (i) => i.local === first && !i.reexport,
  );
  const reexportedFrom = importedFrom
    ? undefined
    : index.imports?.find((i) => i.reexport && i.local === first);
  const lines = splitLines(file.content);
  const search = searchSource(lines, symbol);
  const facts = {
    index,
    empty: file.content.trim() === "",
    hits: search.hits,
    imported: !!(importedFrom ?? reexportedFrom),
  };
  const status = facts.imported ? "NOT_FOUND" : statusOfMissing(facts);
  const uri = { type: "file" as const, value: resolved.uri };

  if (status === "FOUND") {
    const declared = search.hits.filter((h) => h.kind !== "use");
    const chosen =
      declared[Math.min(Math.max((pick ?? 1) - 1, 0), declared.length - 1)];
    const block = blockAt(lines, chosen.line);
    const others = declared.filter((h) => h !== chosen);
    const head = [
      `Status: FOUND at line ${chosen.line + 1}, from the source itself (symbol extraction, coverage ${coverageOf(index)}, does not list it)`,
      search.otherCase
        ? `Written "${matchedText(lines[chosen.line], symbol)}" in this file.`
        : "",
      others.length > 0
        ? `Also introduced at line ${lineList(others)}; pass index=N to read another.`
        : "",
    ];
    return [
      await readAround(
        filepath,
        block.start + 1,
        block.end + 1,
        head,
        `${symbol} (${getUriPathBasename(resolved.uri)})`,
        extras,
        uri,
      ),
    ];
  }

  const report = notFoundReport({
    ...facts,
    status,
    symbol,
    displayPath: resolved.displayPath,
    lineCount: lines.length,
    suggestions: resolution.suggestions,
    importedFrom,
    reexportedFrom,
  });
  if (status === "NOT_FOUND") {
    // an answer, not a failure: nothing went wrong and there is nothing to retry
    return [
      {
        name: `${symbol} (not in this file)`,
        description: `${resolved.displayPath}: ${symbol} is not declared here`,
        content: report,
        uri,
      },
    ];
  }

  // The name is there but nothing shows whether it is declared: show the place it appears first.
  const { start, end } = usesWindow(search.hits, lines.length);
  return [
    await readAround(
      filepath,
      start,
      end,
      [report],
      `${symbol} (${status.toLowerCase()})`,
      extras,
      uri,
    ),
  ];
};

const USE_CONTEXT_LINES = 12;
const USE_WINDOW_LINES = 80;

/** 1-based lines around the first uses that fit in one bounded window. */
function usesWindow(hits: SourceHit[], total: number) {
  const first = hits[0].line + 1;
  const start = Math.max(1, first - USE_CONTEXT_LINES);
  let last = first;
  for (const h of hits) {
    if (h.line + 1 + USE_CONTEXT_LINES - start < USE_WINDOW_LINES)
      last = h.line + 1;
  }
  return { start, end: Math.min(total, last + USE_CONTEXT_LINES) };
}

function matchedText(line: string, symbol: string): string {
  const name = searchableName(symbol);
  const at = line.toLowerCase().indexOf(name.toLowerCase());
  return at < 0 ? name : line.slice(at, at + name.length);
}

/**
 * Runs read_file on a bounded range and returns its result under what the lookup established. If
 * read_file is not available, or fails, that is said, with the lines: no source is made up.
 */
async function readAround(
  filepath: string,
  startLine: number,
  endLine: number,
  head: string[],
  name: string,
  extras: ToolExtras,
  uri: { type: "file"; value: string },
) {
  const intro = head.filter(Boolean).join("\n");
  const range = `lines ${startLine}-${endLine}`;
  const tools = extras.config.tools;
  let problem: string | undefined;
  if (
    tools &&
    !tools.some((t) => t.function.name === BuiltInToolNames.ReadFile)
  ) {
    problem = "read_file is not available in this configuration";
  } else {
    try {
      const [read] = await readFileImpl(
        { filepath, startLine, endLine },
        extras,
      );
      return {
        ...read,
        name,
        content: `${intro}\n[source read automatically with read_file, ${range}]\n${read.content}`,
      };
    } catch (e) {
      problem = `read_file failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  return {
    name,
    description: `${filepath}: source not read`,
    content: `${intro}\nThe source could not be shown (${problem}). The place to look is ${range} of ${filepath}; what is written there is not known.`,
    uri,
  };
}

function parseFirst(symbol: string): string {
  return symbol.trim().split(/\s*(?:::|[.#])\s*/)[0] ?? symbol;
}
