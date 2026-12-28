import { sameCallback } from "./callbacks";
import {
  emptyIndex,
  finalizeTree,
  ProviderReport,
  SymbolIndex,
  SymbolKindName,
  SymbolNode,
  SymbolRange,
} from "./types";

/**
 * Reconciliation of the language server's symbols and the syntax tree's symbols for ONE text
 * snapshot. The two are neither blindly merged nor merely selected between.
 *
 * Authority
 *   One provider is the authority: its hierarchy and declaration ranges win where the two disagree.
 *   - the syntax tree when the language has dedicated extraction rules and the file parsed with no
 *     syntax errors and no unmodelled constructs (its ranges include decorators, `export`, and
 *     overload signatures exactly; it is deterministic);
 *   - the language server otherwise (generic grammar, no grammar, or a damaged parse: servers
 *     recover from syntax errors and know languages the extension has no rules for).
 *
 * Matching
 *   Siblings are matched by name, top-down: children are only compared inside matched parents. A
 *   candidate pair needs overlapping ranges; if nothing overlaps but the name is unique among the
 *   siblings on both sides, they are still the same declaration and the disagreement is recorded.
 *   A name is not always the identity: callbacks are the same when they are passed to the same call
 *   with the same text, however it is quoted or shortened, and two callables whose function covers
 *   exactly the same source are the same whatever each provider calls them (the other name is
 *   kept as an alias). Same-named siblings (overloads, accessor pairs, duplicates) are paired in order of proximity.
 *
 * Supplementing
 *   A declaration only one provider reported is KEPT, with that provider as its `source`, in its
 *   proper place: inside the matched parent, or with its whole subtree when the parent was also
 *   only reported by that provider. Nothing is dropped. Matched declarations take the authority's
 *   kind and range; fields the authority lacks (selection range, doc start, signature) come from
 *   the other, and `source` becomes "both".
 *
 * Range conflicts
 *   Same declaration, different extent: if one range contains the other, the wider is used (showing
 *   too much of a declaration is safe, cutting it short is not); otherwise the authority's. Every
 *   conflict is noted (bounded).
 *
 * Completeness
 *   Partial when the file has syntax errors, when the authority itself is partial, or when the
 *   other provider reported structural declarations (a class/function/type, or a member of one) that
 *   the authority did not: that is evidence the authority's rules or server have gaps. A
 *   declaration the NON-authority missed is only noted: it does not make the index partial.
 */

const MAX_NOTES = 8;
const CONTAINER_KINDS = new Set<SymbolKindName>([
  "class",
  "interface",
  "enum",
  "namespace",
  "module",
  "struct",
  "trait",
  "impl",
]);

function cloneNode(n: SymbolNode): SymbolNode {
  return { ...n, parent: undefined, children: n.children.map(cloneNode) };
}

function startsBefore(a: SymbolRange, b: SymbolRange): boolean {
  return (
    a.startLine < b.startLine ||
    (a.startLine === b.startLine && a.startColumn <= b.startColumn)
  );
}
function endsAfter(a: SymbolRange, b: SymbolRange): boolean {
  return (
    a.endLine > b.endLine ||
    (a.endLine === b.endLine && a.endColumn >= b.endColumn)
  );
}
function contains(outer: SymbolRange, inner: SymbolRange): boolean {
  return startsBefore(outer, inner) && endsAfter(outer, inner);
}
function overlaps(a: SymbolRange, b: SymbolRange): boolean {
  return a.startLine <= b.endLine && b.startLine <= a.endLine;
}
const sameLines = (a: SymbolRange, b: SymbolRange) =>
  a.startLine === b.startLine && a.endLine === b.endLine;
const lines = (r: SymbolRange) => `${r.startLine + 1}-${r.endLine + 1}`;

interface Stats {
  /** structural declarations reported only by the non-authority provider */
  otherOnly: string[];
  /** declarations reported only by the authority */
  authorityOnly: string[];
  conflicts: string[];
  authorityName: string;
  otherName: string;
}

function isStructural(parent?: SymbolNode): boolean {
  if (!parent) return true;
  return CONTAINER_KINDS.has(parent.kind) || !!parent.callback;
}

const CALLABLE_KINDS = new Set<SymbolKindName>([
  "function",
  "method",
  "constructor",
]);

function sameName(a: SymbolNode, b: SymbolNode): boolean {
  return a.name === b.name || sameCallback(a.callback, b.callback);
}

/** The function itself is at exactly the same place, so it is one declaration with two names. */
function sameFunction(a: SymbolNode, b: SymbolNode): boolean {
  if (!CALLABLE_KINDS.has(a.kind) || !CALLABLE_KINDS.has(b.kind)) return false;
  const ra = a.functionRange ?? a.range;
  const rb = b.functionRange ?? b.range;
  return (
    ra.startLine === rb.startLine &&
    ra.startColumn === rb.startColumn &&
    ra.endLine === rb.endLine &&
    ra.endColumn === rb.endColumn
  );
}

function otherNames(kept: SymbolNode, other: SymbolNode): string[] | undefined {
  const names = new Set([...(kept.aliases ?? []), ...(other.aliases ?? [])]);
  if (!sameName(kept, other)) names.add(other.name);
  names.delete(kept.name);
  return names.size > 0 ? [...names] : undefined;
}

function mergeLists(
  a: SymbolNode[],
  b: SymbolNode[],
  parent: SymbolNode | undefined,
  st: Stats,
): SymbolNode[] {
  const used = new Set<SymbolNode>();
  const out: SymbolNode[] = [];

  const countIn = (list: SymbolNode[], name: string) =>
    list.filter((n) => n.name === name).length;

  for (const x of a) {
    const candidates = b.filter((y) => !used.has(y) && sameName(x, y));
    let match: SymbolNode | undefined = b.find(
      (y) => !used.has(y) && sameFunction(x, y),
    );
    const overlapping = candidates.filter((y) => overlaps(x.range, y.range));
    if (match) {
      // identified by position
    } else if (overlapping.length > 0) {
      match = overlapping.sort(
        (p, q) =>
          Math.abs(p.range.startLine - x.range.startLine) -
          Math.abs(q.range.startLine - x.range.startLine),
      )[0];
    } else if (
      !x.callback &&
      candidates.length === 1 &&
      countIn(a, x.name) === 1 &&
      countIn(b, x.name) === 1
    ) {
      match = candidates[0];
    }

    if (!match) {
      out.push(cloneNode(x));
      st.authorityOnly.push(x.name);
      continue;
    }
    used.add(match);
    const y = match;
    const merged: SymbolNode = {
      ...x,
      parent: undefined,
      source: "both",
      selectionRange: x.selectionRange ?? y.selectionRange,
      docStartLine: x.docStartLine ?? y.docStartLine,
      signature: x.signature ?? y.signature,
      detail: x.detail ?? y.detail,
      scopeName: x.scopeName ?? y.scopeName,
      exported: x.exported ?? y.exported,
      signatureOnly: x.signatureOnly ?? y.signatureOnly,
      callback: x.callback ?? y.callback,
      functionRange: x.functionRange ?? y.functionRange,
      aliases: otherNames(x, y),
      children: [],
    };
    if (!sameLines(x.range, y.range)) {
      const wider =
        contains(y.range, x.range) && !contains(x.range, y.range)
          ? y.range
          : x.range;
      merged.range = wider;
      // a call and the function passed to it are different extents of one thing, not a conflict
      const sameThing =
        !!(x.functionRange ?? y.functionRange) && sameFunction(x, y);
      if (!sameThing && st.conflicts.length < MAX_NOTES) {
        st.conflicts.push(
          `${x.name}: ${st.authorityName} lines ${lines(x.range)}, ${st.otherName} lines ${lines(y.range)}; using lines ${lines(wider)}`,
        );
      }
    }
    merged.children = mergeLists(x.children, y.children, merged, st);
    out.push(merged);
  }

  for (const y of b) {
    if (used.has(y)) continue;
    out.push(cloneNode(y));
    if (isStructural(parent))
      st.otherOnly.push(parent ? `${parent.name}.${y.name}` : y.name);
  }

  return out.sort(
    (p, q) =>
      p.range.startLine - q.range.startLine ||
      p.range.startColumn - q.range.startColumn,
  );
}

export function reconcile(
  uri: string,
  language: string,
  lineCount: number,
  lsp: SymbolIndex | undefined,
  ast: SymbolIndex | undefined,
  providers: { lsp: ProviderReport; ast: ProviderReport },
): SymbolIndex {
  if (!lsp && !ast) {
    const failed = providers.lsp.failed || providers.ast.failed;
    const status = failed ? "error" : "unsupported";
    const idx = emptyIndex(uri, language, lineCount, status, [
      [
        providers.lsp.reason && `language server: ${providers.lsp.reason}`,
        providers.ast.reason && `syntax tree: ${providers.ast.reason}`,
      ]
        .filter(Boolean)
        .join("; ") || "no symbol provider is available for this file",
    ]);
    idx.providers = providers;
    return idx;
  }

  if (!lsp || !ast) {
    const only = (lsp ?? ast) as SymbolIndex;
    const idx: SymbolIndex = { ...only, providers, notes: [] };
    if (!lsp) {
      // the syntax tree alone: its own completeness stands
      idx.diagnostics = [...only.diagnostics];
    }
    return idx;
  }

  const astIsAuthority = ast.modelled === true && ast.status === "complete";
  const authority = astIsAuthority ? ast : lsp;
  const other = astIsAuthority ? lsp : ast;
  const st: Stats = {
    otherOnly: [],
    authorityOnly: [],
    conflicts: [],
    authorityName: astIsAuthority ? "syntax tree" : "language server",
    otherName: astIsAuthority ? "language server" : "syntax tree",
  };

  const roots = mergeLists(authority.roots, other.roots, undefined, st);

  const notes: string[] = [];
  const diagnostics: string[] = [];
  let partial = false;

  if (ast.hasSyntaxErrors) {
    partial = true;
    diagnostics.push(
      ...ast.diagnostics.filter((d) => /syntax error|does not parse/.test(d)),
    );
  }
  if (authority.status === "partial") {
    partial = true;
    diagnostics.push(...authority.diagnostics);
  }
  if (st.otherOnly.length > 0) {
    // the authority lacks declarations the other provider reports
    partial = true;
    diagnostics.push(
      `${st.authorityName} did not report ${st.otherOnly.length} declaration(s) that the ${st.otherName} did: ${st.otherOnly.slice(0, 6).join(", ")}${st.otherOnly.length > 6 ? ", …" : ""}`,
    );
  }
  if (st.authorityOnly.length > 0) {
    // the other provider lacks declarations the authority has: a note, not a gap
    const who = st.otherName;
    notes.push(
      `${who} omitted ${st.authorityOnly.length} declaration(s) that the ${st.authorityName} found: ${st.authorityOnly.slice(0, 6).join(", ")}${st.authorityOnly.length > 6 ? ", …" : ""}; they are included`,
    );
  }
  notes.push(...st.conflicts.map((c) => `range conflict, ${c}`));

  const index = emptyIndex(
    uri,
    language,
    lineCount,
    partial ? "partial" : "complete",
    diagnostics,
  );
  index.source = "merged";
  index.authority = astIsAuthority ? "ast" : "lsp";
  index.roots = roots;
  index.all = finalizeTree(roots);
  index.imports = ast.imports;
  index.notes = notes;
  index.providers = providers;
  index.hasSyntaxErrors = ast.hasSyntaxErrors;
  index.modelled = ast.modelled;
  return index;
}
