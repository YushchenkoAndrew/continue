import { callbackMatch } from "./callbacks";
import {
  depthOf,
  ImportBinding,
  SymbolIndex,
  SymbolKindName,
  SymbolNode,
} from "./types";

/**
 * File-local symbol resolution over a SymbolIndex: qualified names, overload sets, duplicates in
 * different scopes. Nothing here reads source text or other files. Cross-file questions
 * ("where is this imported name declared?") belong to the language server (find_definition).
 */

const CALLABLE = new Set<SymbolKindName>([
  "function",
  "method",
  "constructor",
  "accessor",
]);

export interface SymbolMatch {
  /** The node to show: the first declaration of an overload set. */
  node: SymbolNode;
  /** Every declaration of the logical symbol (overload signatures + implementation), in order. */
  declarations: SymbolNode[];
}

export type Resolution =
  | { status: "found"; match: SymbolMatch; note?: string }
  | { status: "ambiguous"; matches: SymbolMatch[] }
  | {
      status: "not-found";
      suggestions: string[];
      importedFrom?: ImportBinding;
    };

export function parseQuery(query: string): string[] {
  return query
    .trim()
    .split(/\s*(?:::|[.#])\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function scopeNameOf(n: SymbolNode): string {
  return n.scopeName ?? n.name;
}

/** Does the chain of ancestors of `node` end with the given leading segments? */
function ancestorsMatch(
  node: SymbolNode,
  leading: string[],
  fold: boolean,
): boolean {
  let p = node.parent;
  for (let i = leading.length - 1; i >= 0; i--) {
    if (!p) return false;
    const a = scopeNameOf(p);
    if (fold ? a.toLowerCase() !== leading[i].toLowerCase() : a !== leading[i])
      return false;
    p = p.parent;
  }
  return true;
}

function siblingsOf(index: SymbolIndex, n: SymbolNode): SymbolNode[] {
  return n.parent ? n.parent.children : index.roots;
}

/**
 * Adjacent declarations of one name that are one thing to a reader. Callbacks never are: two
 * neighbouring blocks with the same text are two blocks.
 */
function isOverloadOf(a: SymbolNode, b: SymbolNode): boolean {
  return (
    a.name === b.name &&
    !a.callback &&
    !b.callback &&
    CALLABLE.has(a.kind) &&
    CALLABLE.has(b.kind)
  );
}

/** Overload signatures and their implementation, getter/setter pairs: adjacent, same name. */
function groupOverloads(
  index: SymbolIndex,
  nodes: SymbolNode[],
): SymbolMatch[] {
  const sorted = [...nodes].sort(
    (a, b) =>
      a.range.startLine - b.range.startLine ||
      a.range.startColumn - b.range.startColumn,
  );
  const groups: SymbolMatch[] = [];
  for (const n of sorted) {
    const last = groups[groups.length - 1];
    const prev = last?.declarations[last.declarations.length - 1];
    if (prev && prev.parent === n.parent && isOverloadOf(prev, n)) {
      const sibs = siblingsOf(index, n);
      // nothing else declared between the two: they are one logical symbol
      if (sibs.indexOf(n) - sibs.indexOf(prev) === 1) {
        last.declarations.push(n);
        continue;
      }
    }
    groups.push({ node: n, declarations: [n] });
  }
  return groups;
}

function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(
        prev[j] + 1,
        prev[j - 1] + 1,
        diag + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      diag = tmp;
    }
  }
  return prev[b.length];
}

/** Names that exist in the index and look like what was asked for, with their lines. */
export function suggestionsFor(
  index: SymbolIndex,
  query: string,
  limit = 8,
): string[] {
  const segs = parseQuery(query);
  const leaf = (segs[segs.length - 1] ?? query).toLowerCase();
  if (!leaf) return [];
  const scored: { q: string; score: number }[] = [];
  const lines = (n: SymbolNode) =>
    `${n.qualifiedName} (lines ${n.range.startLine + 1}-${n.range.endLine + 1})`;
  for (const n of index.all) {
    const name = n.name.toLowerCase();
    let score = -1;
    if (name === leaf) score = 0;
    else if (name.includes(leaf) || (name.length >= 3 && leaf.includes(name)))
      score = 1;
    else if (leaf.length >= 4 && editDistance(name, leaf) <= 2) score = 2;
    if (score >= 0) scored.push({ q: lines(n), score });
  }
  return [
    ...new Set(scored.sort((a, b) => a.score - b.score).map((s) => s.q)),
  ].slice(0, limit);
}

/** Names that are not identifiers: another spelling of a declaration, or what a callback is for. */
function resolveOtherName(
  index: SymbolIndex,
  query: string,
): Resolution | undefined {
  const q = query.trim();
  const asMatches = (nodes: SymbolNode[]) =>
    nodes.map((node) => ({ node, declarations: [node] }));
  const answer = (nodes: SymbolNode[], note?: string): Resolution =>
    nodes.length === 1
      ? { status: "found", match: asMatches(nodes)[0], note }
      : { status: "ambiguous", matches: asMatches(nodes) };

  const named = index.all.filter(
    (n) => n.name === q || n.qualifiedName === q || n.aliases?.includes(q),
  );
  if (named.length > 0) return answer(named);

  const byText = index.all.filter((n) => callbackMatch(n, q) === 2);
  if (byText.length > 0) return answer(byText);

  // only what is called ("suite"): the outermost block of that kind contains the others
  const byCallee = index.all.filter((n) => callbackMatch(n, q) === 1);
  if (byCallee.length === 0) return undefined;
  const depth = Math.min(...byCallee.map(depthOf));
  const outer = byCallee.filter((n) => depthOf(n) === depth);
  const inside = byCallee.length - outer.length;
  return answer(
    outer,
    inside > 0
      ? `${inside} more ${q} block(s) inside it; name one by its text to read only that`
      : undefined,
  );
}

export function resolveSymbol(
  index: SymbolIndex,
  query: string,
  imports?: ImportBinding[],
): Resolution {
  const segs = parseQuery(query);
  if (segs.length === 0) return { status: "not-found", suggestions: [] };
  const leaf = segs[segs.length - 1];
  const leading = segs.slice(0, -1);

  for (const fold of [false, true]) {
    let hits = index.all.filter(
      (n) =>
        (fold
          ? n.name.toLowerCase() === leaf.toLowerCase()
          : n.name === leaf) && ancestorsMatch(n, leading, fold),
    );
    // Java/C#/C++ constructors carry their class's name: `Foo` means the class, `Foo.Foo` the constructor.
    hits = hits.filter(
      (n) => !(n.kind === "constructor" && n.parent && hits.includes(n.parent)),
    );
    if (hits.length === 0) continue;
    const groups = groupOverloads(index, hits);
    const note = fold ? "matched case-insensitively" : undefined;
    // A name that exists at several depths: the shallower declaration is the one the file is
    // "about" only when the query says so (`A.b` vs `b`); otherwise it is ambiguous.
    if (groups.length === 1) return { status: "found", match: groups[0], note };
    return { status: "ambiguous", matches: groups };
  }

  const other = resolveOtherName(index, query);
  if (other) return other;

  const importedFrom = imports?.find((i) => i.local === segs[0] && !i.reexport);
  return {
    status: "not-found",
    suggestions: suggestionsFor(index, query),
    importedFrom,
  };
}

/** The declaration node (any depth) whose name starts on `line` (0-based), innermost first. */
export function nodeNamedAtLine(
  index: SymbolIndex,
  name: string,
  line: number,
): SymbolNode | undefined {
  const hits = index.all.filter(
    (n) => n.name === name && (n.selectionRange ?? n.range).startLine === line,
  );
  return hits.sort((a, b) => depthOf(b) - depthOf(a))[0];
}

/** Collapsed outline rows: overload sets are one row. */
export interface OutlineRow {
  node: SymbolNode;
  depth: number;
  declarations: SymbolNode[];
}

export function outlineRows(index: SymbolIndex): OutlineRow[] {
  const rows: OutlineRow[] = [];
  const visit = (nodes: SymbolNode[], depth: number) => {
    let i = 0;
    while (i < nodes.length) {
      const first = nodes[i];
      const decls = [first];
      while (i + 1 < nodes.length && isOverloadOf(first, nodes[i + 1])) {
        decls.push(nodes[++i]);
      }
      rows.push({ node: first, depth, declarations: decls });
      // children of the group's implementation (last declaration) are the real members
      const owner = decls[decls.length - 1];
      visit(owner.children, depth + 1);
      i++;
    }
  };
  visit(index.roots, 0);
  return rows;
}

export function extentOf(m: { declarations: SymbolNode[] }): {
  startLine: number;
  endLine: number;
} {
  const first = m.declarations[0];
  const last = m.declarations[m.declarations.length - 1];
  return {
    startLine: Math.min(first.range.startLine, last.range.startLine),
    endLine: Math.max(first.range.endLine, last.range.endLine),
  };
}
