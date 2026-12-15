import { ToolImpl } from ".";
import { LanguageQueryLocation, ToolExtras } from "../..";
import { throwIfFileIsSecurityConcern } from "../../indexing/ignore";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { resolveInputPath } from "../../util/pathResolver";
import { findUriInDirs, getUriPathBasename } from "../../util/uri";
import { getStringArg } from "../parseArgs";
import {
  buildContinuationNote,
  formatNumberedLines,
  readBudgetChars,
  splitLines,
  takeLineWindow,
} from "./readBudget";
import {
  buildOutline,
  entryAtLine,
  findSymbolEntries,
  formatOutline,
  OutlineEntry,
  TreeSymbol,
} from "./outlineCore";

interface Loaded {
  resolved: { uri: string; displayPath: string };
  content: string;
  entries: OutlineEntry[];
}

async function loadOutlineAt(
  resolved: { uri: string; displayPath: string },
  extras: ToolExtras,
): Promise<Loaded> {
  throwIfFileIsSecurityConcern(resolved.displayPath);
  const content = await extras.ide.readFile(resolved.uri);

  let treeSymbols: TreeSymbol[] = [];
  try {
    const { getSymbolsForFile } = await import("../../util/treeSitter");
    const symbols = await getSymbolsForFile(resolved.uri, content);
    treeSymbols = (symbols ?? []).map((s) => ({
      name: s.name,
      startLine: s.range.start.line + 1,
      endLine: s.range.end.line,
    }));
  } catch {
    // tree-sitter is optional; regex outline still works
  }
  const entries = buildOutline(content, resolved.displayPath, treeSymbols);
  return { resolved, content, entries };
}

async function loadOutline(filepath: string, extras: ToolExtras) {
  const resolved = await resolveInputPath(extras.ide, filepath);
  if (!resolved) {
    throw new ContinueError(
      ContinueErrorReason.FileNotFound,
      `File "${filepath}" does not exist or is not accessible. Check the path and try again.`,
    );
  }
  return loadOutlineAt(resolved, extras);
}

export const fileOutlineImpl: ToolImpl = async (args, extras) => {
  const filepath = getStringArg(args, "filepath");
  const query = typeof args?.query === "string" ? args.query.trim() : "";
  const { resolved, content, entries } = await loadOutline(filepath, extras);
  const total = splitLines(content).length;

  let shown: OutlineEntry[] = entries;
  if (query) {
    shown = findSymbolEntries(entries, query);
  }

  const budget = Math.floor(
    readBudgetChars(extras.config.selectedModelByRole.chat?.contextLength) / 2,
  );
  let text = formatOutline(shown);
  let note = "";
  if (text.length > budget) {
    let n = shown.length;
    while (n > 1 && formatOutline(shown.slice(0, n)).length > budget) {
      n = Math.floor(n * 0.8);
    }
    text = formatOutline(shown.slice(0, n));
    note = `\n[${shown.length - n} more entries not shown. Pass query="name" to filter.]`;
  }
  if (shown.length === 0) {
    text =
      entries.length === 0
        ? "(no declarations recognised; use read_file with startLine/endLine)"
        : `(no symbol matching "${query}")`;
  }

  return [
    {
      name: getUriPathBasename(resolved.uri),
      description: `Outline of ${resolved.displayPath}`,
      content: `${resolved.displayPath} (${total} lines). Format: start-end kind name\n${text}${note}`,
      uri: { type: "file", value: resolved.uri },
    },
  ];
};

// ---------------------------------------------------------------------------------------------
// Finding a symbol that is not declared in the file the model named.
//
// read_symbol(file, symbol) is most often asked about a name the file merely uses: a DTO or type
// it imports, a class it extends. Rather than failing, the tool follows the name to where it is
// declared, in this order:
//   1. the IDE's language server (definition of the name as used or imported here): handles path
//      aliases, barrel files and node_modules;
//   2. the file's own import statement, resolved on disk, following `export ... from` re-exports;
//   3. a workspace search for a declaration with that name.
// The result says where the symbol was found and why.
// ---------------------------------------------------------------------------------------------

interface Found {
  loaded: Loaded;
  matches: OutlineEntry[];
  via: string;
}

const MODULE_SUFFIXES = [
  ".ts",
  ".tsx",
  ".d.ts",
  ".js",
  ".jsx",
  ".mjs",
  "/index.ts",
  "/index.tsx",
  "/index.js",
];
const MAX_REEXPORT_DEPTH = 3;
const MAX_SEARCH_FILES = 5;

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const wordRe = (name: string) =>
  new RegExp(`(?<![\\w$])${escapeRe(name)}(?![\\w$])`);
const IMPORT_RE = /import\s+(?:type\s+)?([^;'"]*?)\s*from\s*['"]([^'"]+)['"]/g;

function lineOf(
  text: string,
  offset: number,
): { line: number; character: number } {
  let line = 0;
  let last = -1;
  for (
    let i = text.indexOf("\n");
    i !== -1 && i < offset;
    i = text.indexOf("\n", i + 1)
  ) {
    line++;
    last = i;
  }
  return { line, character: offset - (last + 1) };
}

/** Line ranges (0-based, inclusive) of the file's import statements. */
function importRanges(content: string): [number, number][] {
  return [...content.matchAll(IMPORT_RE)].map((m) => [
    lineOf(content, m.index!).line,
    lineOf(content, m.index! + m[0].length).line,
  ]);
}

/** Where `name` first appears: in an import if there is one, else outside comments. */
function positionOfName(content: string, name: string) {
  const re = wordRe(name);
  for (const m of content.matchAll(IMPORT_RE)) {
    const at = m[0].indexOf(m[1]);
    const hit = re.exec(m[1]);
    if (hit && at !== -1) return lineOf(content, m.index! + at + hit.index);
  }
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) continue;
    const hit = re.exec(lines[i]);
    if (hit) return { line: i, character: hit.index };
  }
  return undefined;
}

function importSpecOf(content: string, name: string): string | undefined {
  const re = wordRe(name);
  for (const m of content.matchAll(IMPORT_RE)) {
    if (re.test(m[1])) return m[2];
  }
  return undefined;
}

/** `export { name } from "x"` and `export * from "x"` specifiers that may provide `name`. */
function reexportSpecsOf(content: string, name: string): string[] {
  const specs: string[] = [];
  const re = wordRe(name);
  for (const m of content.matchAll(
    /export\s+(?:type\s+)?(\*|\{[^}]*\})(?:\s+as\s+\w+)?\s*from\s*['"]([^'"]+)['"]/g,
  )) {
    if (m[1] === "*" || re.test(m[1])) specs.push(m[2]);
  }
  return specs;
}

function joinPath(fromFile: string, spec: string): string {
  const parts = fromFile.split("/").slice(0, -1);
  for (const seg of spec.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg !== "." && seg !== "") parts.push(seg);
  }
  return parts.join("/");
}

/** Paths a module specifier may stand for, best guess first (no extension probing here). */
function moduleBases(importer: string, spec: string): string[] {
  if (spec.startsWith(".")) return [joinPath(importer, spec)];
  const bases = [spec];
  if (spec.startsWith("@/") || spec.startsWith("~/"))
    bases.push(`src/${spec.slice(2)}`);
  else if (!spec.startsWith("@")) bases.push(`src/${spec}`); // tsconfig baseUrl "./src"
  return bases;
}

async function displayOf(uri: string, extras: ToolExtras): Promise<string> {
  try {
    const dirs = await extras.ide.getWorkspaceDirs();
    const { relativePathOrBasename, foundInDir } = findUriInDirs(uri, dirs);
    if (foundInDir) return relativePathOrBasename;
  } catch {
    // fall through
  }
  return uri;
}

// Following a name may only lead to files inside the workspace: the file-access policy was
// checked for the file the model named, not for wherever the name leads.
async function loadUri(
  uri: string,
  extras: ToolExtras,
): Promise<Loaded | undefined> {
  try {
    const dirs = await extras.ide.getWorkspaceDirs();
    if (!findUriInDirs(uri, dirs).foundInDir) return undefined;
    return await loadOutlineAt(
      { uri, displayPath: await displayOf(uri, extras) },
      extras,
    );
  } catch {
    return undefined;
  }
}

async function loadPath(
  path: string,
  extras: ToolExtras,
): Promise<Loaded | undefined> {
  try {
    const resolved = await resolveInputPath(extras.ide, path);
    if (!resolved || !resolved.isWithinWorkspace) return undefined;
    return await loadOutlineAt(
      { uri: resolved.uri, displayPath: await displayOf(resolved.uri, extras) },
      extras,
    );
  } catch {
    return undefined;
  }
}

function declarationsNamed(
  entries: OutlineEntry[],
  name: string,
): OutlineEntry[] {
  return entries.filter((e) => e.name === name);
}

/** 2. Follow an import specifier on disk, through re-export files. */
async function followModule(
  extras: ToolExtras,
  importer: string,
  spec: string,
  name: string,
  depth: number,
  seen: Set<string>,
): Promise<Found | undefined> {
  for (const base of moduleBases(importer, spec)) {
    const candidates =
      /\.\w+$/.test(base) && !/\.(?:js|mjs)$/.test(base) ? [base] : [];
    candidates.push(
      ...MODULE_SUFFIXES.map(
        (suffix) => base.replace(/\.(?:js|mjs)$/, "") + suffix,
      ),
    );
    for (const candidate of candidates) {
      const loaded = await loadPath(candidate, extras);
      if (!loaded || seen.has(loaded.resolved.uri)) continue;
      seen.add(loaded.resolved.uri);

      const matches = declarationsNamed(loaded.entries, name);
      if (matches.length > 0) {
        return { loaded, matches, via: `imported from "${spec}"` };
      }
      if (depth < MAX_REEXPORT_DEPTH) {
        for (const next of reexportSpecsOf(loaded.content, name)) {
          const found = await followModule(
            extras,
            loaded.resolved.displayPath,
            next,
            name,
            depth + 1,
            seen,
          );
          if (found) return found;
        }
      }
      return undefined; // the module exists but does not declare or re-export the name
    }
  }
  return undefined;
}

/** 1. Ask the language server where the name is defined. */
async function viaLanguageServer(
  extras: ToolExtras,
  from: Loaded,
  name: string,
  seen: Set<string>,
): Promise<Found | undefined> {
  if (!extras.ide.languageQuery) return undefined;
  const pos = positionOfName(from.content, name);
  if (!pos) return undefined;
  let locations: LanguageQueryLocation[];
  try {
    const res = await extras.ide.languageQuery({
      kind: "definition",
      filepath: from.resolved.uri,
      line: pos.line,
      character: pos.character,
    });
    if (!res.supported) return undefined;
    locations = res.locations ?? [];
  } catch {
    return undefined;
  }

  const imports = importRanges(from.content);
  for (const loc of locations) {
    const sameFile = loc.filepath === from.resolved.uri;
    // the import specifier itself is not a definition
    if (sameFile && imports.some(([a, b]) => loc.line >= a && loc.line <= b))
      continue;
    const loaded = sameFile ? from : await loadUri(loc.filepath, extras);
    if (!loaded) continue;
    if (!sameFile) seen.add(loaded.resolved.uri);

    const nearby = declarationsNamed(loaded.entries, name).filter(
      (e) => Math.abs(e.declLine - (loc.line + 1)) <= 2,
    );
    // the server knows the line even where the pattern rules do not recognise the declaration
    const matches =
      nearby.length > 0
        ? nearby
        : [
            entryAtLine(
              loaded.content,
              loaded.resolved.displayPath,
              loc.line + 1,
              name,
            ),
          ];
    return {
      loaded,
      matches,
      via: sameFile
        ? "located by the language server"
        : "defined elsewhere (language server)",
    };
  }
  return undefined;
}

/** 3. Search the workspace for a declaration with that name. */
async function viaWorkspaceSearch(
  extras: ToolExtras,
  from: Loaded,
  name: string,
  seen: Set<string>,
): Promise<Found[]> {
  let raw: string;
  try {
    raw = await extras.ide.getSearchResults(
      `\\b(?:class|interface|type|enum|function|const|let|var|def|fn|struct|trait|object)\\s+${escapeRe(name)}\\b`,
      50,
    );
  } catch {
    return [];
  }
  const files = [
    ...new Set([...raw.matchAll(/^\.\/(.+)$/gm)].map((m) => m[1].trim())),
  ];
  const shared = (p: string) => {
    const a = p.split("/");
    const b = from.resolved.displayPath.split("/");
    let n = 0;
    while (n < a.length && n < b.length && a[n] === b[n]) n++;
    return n;
  };
  files.sort((a, b) => shared(b) - shared(a) || a.localeCompare(b));

  const found: Found[] = [];
  for (const file of files.slice(0, MAX_SEARCH_FILES)) {
    const loaded = await loadPath(file, extras);
    if (!loaded || seen.has(loaded.resolved.uri)) continue;
    const matches = declarationsNamed(loaded.entries, name);
    if (matches.length > 0)
      found.push({ loaded, matches, via: "found by searching the workspace" });
  }
  return found;
}

async function locateElsewhere(
  extras: ToolExtras,
  from: Loaded,
  name: string,
): Promise<Found[]> {
  const seen = new Set<string>([from.resolved.uri]);

  const lsp = await viaLanguageServer(extras, from, name, seen);
  if (lsp) return [lsp];

  const spec = importSpecOf(from.content, name);
  if (spec) {
    const followed = await followModule(
      extras,
      from.resolved.displayPath,
      spec,
      name,
      0,
      seen,
    );
    if (followed) return [followed];
  }
  return viaWorkspaceSearch(extras, from, name, seen);
}

function renderSymbol(
  found: Found,
  args: any,
  extras: ToolExtras,
  prefix = "",
  suffix = "",
) {
  const { loaded, matches } = found;
  const idx =
    typeof args?.index === "number" &&
    args.index >= 1 &&
    args.index <= matches.length
      ? args.index - 1
      : 0;
  const entry = matches[idx];
  const lines = splitLines(loaded.content);
  const window = takeLineWindow(
    lines,
    entry.startLine,
    readBudgetChars(extras.config.selectedModelByRole.chat?.contextLength),
    entry.endLine,
  );
  const note = buildContinuationNote({
    displayPath: loaded.resolved.displayPath,
    window,
    totalLines: lines.length,
    requestedEnd: entry.endLine,
  });
  const others =
    matches.length > 1
      ? `\n[${matches.length - 1} other match(es): ${matches
          .filter((_, i) => i !== idx)
          .slice(0, 6)
          .map(
            (m, i) =>
              `#${i + (i >= idx ? 2 : 1)} ${m.kind} ${m.name} @${m.declLine}`,
          )
          .join("; ")}. Pass index to choose.]`
      : "";

  return [
    {
      name: `${entry.name} (${getUriPathBasename(loaded.resolved.uri)})`,
      description: `${loaded.resolved.displayPath} (lines ${window.startLine}-${window.endLine})`,
      content: `${prefix}${formatNumberedLines(window.lines, window.startLine)}\n${note}${others}${suffix}`,
      uri: { type: "file" as const, value: loaded.resolved.uri },
    },
  ];
}

export const readSymbolImpl: ToolImpl = async (args, extras) => {
  const filepath = getStringArg(args, "filepath");
  const symbol = getStringArg(args, "symbol");
  const loaded = await loadOutline(filepath, extras);
  const matches = findSymbolEntries(loaded.entries, symbol);
  const leaf =
    symbol
      .split(/[.#:]+/)
      .filter(Boolean)
      .pop() ?? symbol;

  // Declared in this file: an exact name, or a "Class.method" style query that resolved.
  const exact = matches.filter((m) => m.name === leaf);
  if (exact.length > 0 || (matches.length > 0 && symbol.includes("."))) {
    return renderSymbol({ loaded, matches, via: "" }, args, extras);
  }

  // Not declared here under that exact name: follow it to where it is declared.
  const elsewhere = await locateElsewhere(extras, loaded, leaf);
  if (elsewhere.length > 0) {
    const [first, ...rest] = elsewhere;
    const header = `[${leaf} is not declared in ${loaded.resolved.displayPath}; ${first.via}: ${first.loaded.resolved.displayPath}]\n`;
    const more = rest.length
      ? `\n[also declared in: ${rest.map((r) => r.loaded.resolved.displayPath).join(", ")}]`
      : "";
    return renderSymbol(first, args, extras, header, more);
  }

  // Only partial/case-insensitive candidates in this file: better than nothing.
  if (matches.length > 0) {
    return renderSymbol({ loaded, matches, via: "" }, args, extras);
  }

  const names = [...new Set(loaded.entries.map((e) => e.name))].slice(0, 25);
  const escaped = escapeRe(leaf);
  const declLike = new RegExp(
    `^(?:(?:export|public|private|protected|static|async|readonly|override|abstract|get|set|function|def|func|fn)\\s+)*${escaped}\\s*[(<=:]`,
  );
  const hits = splitLines(loaded.content)
    .map((line, i) => ({ line: line.trim(), n: i + 1 }))
    .filter((l) => declLike.test(l.line))
    .slice(0, 3)
    .map((l) => `line ${l.n}: ${l.line.slice(0, 100)}`);
  throw new ContinueError(
    ContinueErrorReason.Unspecified,
    `Symbol "${symbol}" not found in ${loaded.resolved.displayPath}, and no declaration of it was found through its imports or a workspace search.` +
      (hits.length
        ? ` Lines that look like it: ${hits.join("; ")}; use read_file with startLine/endLine.`
        : names.length
          ? ` Known symbols: ${names.join(", ")}.`
          : " Use file_outline or read_file."),
  );
};
