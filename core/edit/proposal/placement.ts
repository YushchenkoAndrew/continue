/**
 * Where code goes: positions for "insert before/after this function", "inside this class",
 * "with the imports", "at the end of the file", and ranges for "replace this symbol".
 *
 * Declarations come from the shared symbol index (language server and/or syntax tree, see
 * tools/symbols), imports from the syntax tree. Nothing here uses regular expressions to find
 * code structure; the only text rules are about blank lines and indentation around the place.
 */

import type Parser from "web-tree-sitter";

import { getParserForFile } from "../../util/treeSitter";
import {
  SymbolMatch,
  extentOf,
  resolveSymbol,
} from "../../tools/symbols/resolve";
import type { SymbolIndex, SymbolNode } from "../../tools/symbols/types";

import type { ChangeSpec } from "./proposal";
import {
  Eol,
  detectEol,
  detectIndent,
  fitBlockToIndent,
  leadingWhitespace,
  lineStarts,
} from "./text";

/**
 * `node` pins the exact declaration when the caller already chose one (two declarations may share
 * a qualified name); without it `symbol` is looked up by name.
 */
type SymbolTarget = { symbol: string; node?: SymbolNode };

export type Where =
  | ({ type: "before-symbol" } & SymbolTarget)
  | ({ type: "after-symbol" } & SymbolTarget)
  | ({ type: "class-start" } & SymbolTarget)
  | ({ type: "class-end" } & SymbolTarget)
  | { type: "imports" }
  | { type: "file-end" };

export type Planned =
  | { ok: true; change: ChangeSpec; summary: string }
  | { ok: false; reason: string; candidates?: string[] };

const CONTAINER_KINDS = new Set([
  "class",
  "interface",
  "struct",
  "trait",
  "impl",
  "enum",
  "namespace",
  "module",
]);

interface Doc {
  text: string;
  lines: string[];
  starts: number[];
  eol: Eol;
  unit: string;
}

function docOf(text: string): Doc {
  return {
    text,
    lines: text.split("\n").map((l) => l.replace(/\r$/, "")),
    starts: lineStarts(text),
    eol: detectEol(text),
    unit: detectIndent(text).unit,
  };
}

const isBlank = (s: string | undefined) => s === undefined || s.trim() === "";
/** a line after which a new block needs no blank line in front of it */
const opensScope = (s: string | undefined) =>
  s !== undefined && /[{(\[:]\s*$/.test(s);
/** a line that only closes a scope */
const closesScope = (s: string | undefined) =>
  s !== undefined && /^\s*[})\]]/.test(s);

function offsetOfLine(d: Doc, line: number): number {
  return line >= d.starts.length ? d.text.length : d.starts[line];
}

const sameDeclaration = (a: SymbolNode, b: SymbolNode) =>
  a.name === b.name &&
  a.kind === b.kind &&
  a.range.startLine === b.range.startLine &&
  a.range.endLine === b.range.endLine;

/** The overload set (usually just one declaration) that `node` belongs to. */
function groupContaining(index: SymbolIndex, node: SymbolNode): SymbolMatch {
  const r = resolveSymbol(index, node.qualifiedName);
  const groups =
    r.status === "found"
      ? [r.match]
      : r.status === "ambiguous"
        ? r.matches
        : [];
  return (
    groups.find((g) =>
      g.declarations.some((d) => sameDeclaration(d, node)),
    ) ?? { node, declarations: [node] }
  );
}

function resolve(
  index: SymbolIndex,
  query: string,
  pinned?: SymbolNode,
):
  | { ok: true; node: SymbolNode; startLine: number; endLine: number }
  | { ok: false; reason: string; candidates?: string[] } {
  let match: SymbolMatch;
  if (pinned) {
    match = groupContaining(index, pinned);
  } else {
    const r = resolveSymbol(index, query);
    if (r.status === "ambiguous") {
      return {
        ok: false,
        reason: `"${query}" matches several declarations; name it more precisely`,
        candidates: r.matches.map((m) => m.node.qualifiedName),
      };
    }
    if (r.status !== "found") {
      return {
        ok: false,
        reason: `no symbol named "${query}" in this file`,
        candidates: r.suggestions,
      };
    }
    match = r.match;
  }
  const ext = extentOf(match);
  const first = match.declarations[0];
  return {
    ok: true,
    node: match.node,
    startLine: Math.min(ext.startLine, first.docStartLine ?? ext.startLine),
    endLine: ext.endLine,
  };
}

/** What a chosen symbol looked like, so it can be found again after the document changed. */
export interface SymbolIdentity {
  qualifiedName: string;
  kind: SymbolNode["kind"];
  /** the declaration's lines, doc comment included */
  source: string;
  /** how many declarations of this name stood together (overloads) */
  declarations: number;
}

function sourceOf(lines: string[], match: SymbolMatch): string {
  const ext = extentOf(match);
  const first = match.declarations[0];
  const start = Math.min(ext.startLine, first.docStartLine ?? ext.startLine);
  return lines.slice(start, ext.endLine + 1).join("\n");
}

export function symbolIdentity(
  text: string,
  index: SymbolIndex,
  node: SymbolNode,
): SymbolIdentity {
  const group = groupContaining(index, node);
  return {
    qualifiedName: node.qualifiedName,
    kind: node.kind,
    source: sourceOf(docOf(text).lines, group),
    declarations: group.declarations.length,
  };
}

/**
 * Find the chosen declaration again in a newer version of the file. It is found when exactly one
 * declaration of that name and kind has the same source. With `sameSource: false` (inserting next
 * to it, which overwrites nothing) an edited declaration also counts, if it is the only one of
 * that name and kind. Anything else is refused: never a guess between two.
 */
export function relocateSymbol(
  identity: SymbolIdentity,
  text: string,
  index: SymbolIndex,
  opts: { sameSource: boolean },
): { ok: true; node: SymbolNode } | { ok: false; reason: string } {
  const lines = docOf(text).lines;
  const groups: SymbolMatch[] = [];
  for (const n of index.all) {
    if (n.qualifiedName !== identity.qualifiedName || n.kind !== identity.kind)
      continue;
    const group = groupContaining(index, n);
    if (!groups.some((g) => sameDeclaration(g.node, group.node)))
      groups.push(group);
  }
  const name = identity.qualifiedName;
  if (groups.length === 0) {
    return {
      ok: false,
      reason: `${name} no longer exists (removed or renamed)`,
    };
  }
  const exact = groups.filter((g) => sourceOf(lines, g) === identity.source);
  if (exact.length === 1) return { ok: true, node: exact[0].node };
  // a same-named declaration right next to the chosen one is read as part of its overload set
  const grew = groups.some(
    (g) => g.declarations.length > identity.declarations,
  );
  if (exact.length > 1 || grew) {
    return {
      ok: false,
      reason: `${name} now appears more than once, so the chosen one cannot be told apart`,
    };
  }
  if (!opts.sameSource && groups.length === 1) {
    return { ok: true, node: groups[0].node };
  }
  return { ok: false, reason: `${name} was changed after you chose it` };
}

/** The block as it should be written at `indent`, ending without a line break. */
function blockAt(d: Doc, block: string, indent: string): string {
  const trimmed = block.replace(/^(?:[ \t]*\r?\n)+/, "").replace(/\s+$/, "");
  return fitBlockToIndent(trimmed, {
    targetIndent: indent,
    startsMidLine: false,
    docUnit: d.unit,
  });
}

/** Insert whole lines so that the text starts at line `line` (0-based; may be the line after the last). */
function insertLinesAt(
  d: Doc,
  line: number,
  block: string,
  indent: string,
  opts: { blankBefore?: boolean; blankAfter?: boolean },
): ChangeSpec {
  const text = blockAt(d, block, indent);
  const eol = d.eol;
  const lastLine = d.lines.length - 1;
  const endsWithNewline = d.lines[lastLine] === "" && lastLine > 0;
  const prev = d.lines[line - 1];
  const next = d.lines[line];

  let lead = "";
  if (opts.blankBefore && line > 0 && !isBlank(prev) && !opensScope(prev)) {
    lead = eol;
  }
  let trail = "";
  if (
    opts.blankAfter &&
    line <= lastLine &&
    !isBlank(next) &&
    !closesScope(next)
  ) {
    trail = eol;
  }

  if (
    line > lastLine ||
    (line === lastLine && !endsWithNewline && !isBlank(next))
  ) {
    // after the very last line of a file that does not end with a line break
    const at = d.text.length;
    return { start: at, end: at, replacement: eol + lead + text };
  }
  const at = offsetOfLine(d, line);
  return { start: at, end: at, replacement: lead + text + eol + trail };
}

export async function planInsert(
  text: string,
  index: SymbolIndex,
  where: Where,
  block: string,
  uri = index.uri,
): Promise<Planned> {
  const d = docOf(text);

  if (where.type === "file-end") {
    let last = d.lines.length - 1;
    while (last >= 0 && isBlank(d.lines[last])) last--;
    const change = insertLinesAt(d, last + 1, block, "", {
      blankBefore: last >= 0,
    });
    return { ok: true, change, summary: "end of file" };
  }

  if (where.type === "imports") {
    const have = new Set(d.lines.map((l) => l.trim()));
    const wanted = block.split(/\r?\n/).filter((l) => l.trim() !== "");
    if (wanted.every((l) => have.has(l.trim()))) {
      return { ok: false, reason: "those imports are already in the file" };
    }
    const anchors = await importAnchors(text, uri);
    const after = anchors.lastImport;
    if (after === undefined) {
      // no imports yet: below a package clause or a shebang, else the top of the file
      const line =
        anchors.headerEnd !== undefined
          ? anchors.headerEnd + 1
          : d.lines[0]?.startsWith("#!")
            ? 1
            : 0;
      return {
        ok: true,
        change: insertLinesAt(d, line, block, "", { blankAfter: true }),
        summary: "top of file",
      };
    }
    return {
      ok: true,
      change: insertLinesAt(d, after + 1, block, "", {}),
      summary: `after the imports (line ${after + 1})`,
    };
  }

  const r = resolve(index, where.symbol, where.node);
  if (!r.ok) return r;
  const { node, startLine, endLine } = r;

  switch (where.type) {
    case "before-symbol": {
      const indent = leadingWhitespace(d.lines[startLine]);
      return {
        ok: true,
        change: insertLinesAt(d, startLine, block, indent, {
          blankBefore: true,
          blankAfter: true,
        }),
        summary: `before ${node.qualifiedName}`,
      };
    }
    case "after-symbol": {
      const indent = leadingWhitespace(d.lines[startLine]);
      return {
        ok: true,
        change: insertLinesAt(d, endLine + 1, block, indent, {
          blankBefore: true,
          blankAfter: true,
        }),
        summary: `after ${node.qualifiedName}`,
      };
    }
    case "class-start":
    case "class-end": {
      if (!CONTAINER_KINDS.has(node.kind)) {
        return {
          ok: false,
          reason: `${node.qualifiedName} is a ${node.kind}, not a class-like declaration`,
        };
      }
      const members = node.children;
      const classIndent = leadingWhitespace(d.lines[node.range.startLine]);
      const memberIndent = members.length
        ? leadingWhitespace(
            d.lines[members[0].docStartLine ?? members[0].range.startLine],
          )
        : classIndent + d.unit;
      if (where.type === "class-start" && members.length) {
        const first = members[0];
        const line = first.docStartLine ?? first.range.startLine;
        return {
          ok: true,
          change: insertLinesAt(d, line, block, memberIndent, {
            blankAfter: true,
          }),
          summary: `start of ${node.qualifiedName}`,
        };
      }
      const closing = d.lines[node.range.endLine];
      const braceBlock =
        closing !== undefined && /^\s*[})]\s*;?\s*$/.test(closing);
      if (braceBlock) {
        // before the closing brace; a blank line after the previous member
        return {
          ok: true,
          change: insertLinesAt(d, node.range.endLine, block, memberIndent, {
            blankBefore: members.length > 0,
          }),
          summary: `end of ${node.qualifiedName}`,
        };
      }
      if (where.type === "class-start") {
        // indentation-based languages without members: right below the declaration line
        return {
          ok: true,
          change: insertLinesAt(
            d,
            node.range.startLine + 1,
            block,
            memberIndent,
            {},
          ),
          summary: `start of ${node.qualifiedName}`,
        };
      }
      // indentation-based languages (Python): after the last line of the body
      return {
        ok: true,
        change: insertLinesAt(d, node.range.endLine + 1, block, memberIndent, {
          blankBefore: members.length > 0,
        }),
        summary: `end of ${node.qualifiedName}`,
      };
    }
  }
}

/**
 * The whole declaration (all overloads) as a range, ready for a replace. The doc comment above is
 * included only when the new text starts with a comment of its own, so a replacement that does
 * not carry documentation does not silently delete the old one.
 */
export function planReplaceSymbol(
  text: string,
  index: SymbolIndex,
  target: string | SymbolNode,
  block: string,
): Planned {
  const d = docOf(text);
  const r =
    typeof target === "string"
      ? resolve(index, target)
      : resolve(index, target.qualifiedName, target);
  if (!r.ok) return r;
  const first = r.node;
  const declStart = Math.min(
    extentOf({ declarations: [first] }).startLine,
    first.range.startLine,
  );
  const newStartsWithComment = /^\s*(\/\/|\/\*|\*|#|"""|''')/.test(
    block.trimStart(),
  );
  const startLine = newStartsWithComment ? r.startLine : declStart;
  const endLine = r.endLine;
  const indent = leadingWhitespace(d.lines[declStart]);
  const start = offsetOfLine(d, startLine);
  const endsAt =
    endLine + 1 < d.starts.length
      ? d.starts[endLine + 1] - d.eol.length
      : d.text.length;
  const end = Math.max(start, endsAt);
  const replacement = blockAt(d, block, indent);
  return {
    ok: true,
    change: { start, end, replacement },
    summary: `replace ${r.node.qualifiedName} (lines ${startLine + 1}-${endLine + 1})`,
  };
}

/** The innermost declaration containing `line` (0-based), optionally limited to some kinds. */
export function enclosingSymbol(
  index: SymbolIndex,
  line: number,
  kinds?: Set<string>,
): SymbolNode | undefined {
  let best: SymbolNode | undefined;
  for (const n of index.all) {
    if (line < n.range.startLine || line > n.range.endLine) continue;
    if (kinds && !kinds.has(n.kind)) continue;
    if (!best || n.range.startLine >= best.range.startLine) best = n;
  }
  return best;
}

/**
 * Where imports live in the file (0-based lines): the end of the last import statement, and the
 * end of a header that imports must follow (Go's `package` clause).
 */
export async function importAnchors(
  text: string,
  uri: string,
): Promise<{ lastImport?: number; headerEnd?: number }> {
  const parser = await getParserForFile(uri);
  if (!parser) return {};
  let tree: Parser.Tree | undefined;
  try {
    tree = parser.parse(text);
    const out: { lastImport?: number; headerEnd?: number } = {};
    for (const child of tree.rootNode.children) {
      if (IMPORT_NODE_TYPES.has(child.type))
        out.lastImport = child.endPosition.row;
      else if (HEADER_NODE_TYPES.has(child.type))
        out.headerEnd = child.endPosition.row;
    }
    return out;
  } finally {
    tree?.delete();
    parser.delete();
  }
}

/** Top-level syntax node types that are imports in the supported grammars. */
const IMPORT_NODE_TYPES = new Set([
  "import_statement",
  "import_declaration",
  "import_from_statement",
  "future_import_statement",
  "use_declaration",
  "using_directive",
  "using_declaration",
  "preproc_include",
  "namespace_use_declaration",
]);

/** Declarations that must stay above the imports. */
const HEADER_NODE_TYPES = new Set(["package_clause", "package_declaration"]);
