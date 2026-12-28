/**
 * The one representation of a file's symbols, shared by file_outline, read_symbol and the
 * position-based language tools. It is produced by a language-server provider or an AST provider
 * (see SymbolIndexService) and is independent of both.
 *
 * Positions are 0-based (like LSP and tree-sitter); tools print 1-based lines.
 */

export type SymbolKindName =
  | "class"
  | "interface"
  | "enum"
  | "enumMember"
  | "type"
  | "function"
  | "method"
  | "constructor"
  | "accessor"
  | "property"
  | "variable"
  | "constant"
  | "namespace"
  | "module"
  | "struct"
  | "trait"
  | "impl"
  | "other";

export interface SymbolRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

/** What a callback declaration is known by: `callee(label, () => …)`. */
export interface CallbackInfo {
  callee: string;
  /** The text arguments of the call as written, quotes included. */
  label?: string;
}

export interface SymbolNode {
  name: string;
  /** Names of the enclosing symbols and this one, joined with "." (e.g. "Service.getStages"). */
  qualifiedName: string;
  kind: SymbolKindName;
  /** The declaration as a reader sees it: decorators, modifiers, signature and body. */
  range: SymbolRange;
  /** Just the name token; the position language-server queries need. */
  selectionRange?: SymbolRange;
  /** First line of the comment block directly above the declaration, when there is one. */
  docStartLine?: number;
  /** Declaration head (up to the body), whitespace collapsed and bounded. */
  signature?: string;
  /**
   * Name that qualifies this node's children when it differs from its own (a Rust `impl S` block
   * qualifies its methods as `S.method`).
   */
  scopeName?: string;
  /** Provider remark such as "getter", "setter", "overload signature", "parameter property". */
  detail?: string;
  /** Declared with `export` (or `pub`/capitalised in languages where that is the rule), when known. */
  exported?: boolean;
  /** A function passed to a call at statement level (see callbacks.ts). */
  callback?: CallbackInfo;
  /** Where the function itself is, when `range` covers more (the call it is passed to). */
  functionRange?: SymbolRange;
  /** Other names the same declaration goes by, e.g. `handlers.create` for `create`. */
  aliases?: string[];
  /** A declaration without a body: overload signature, abstract or interface member. */
  signatureOnly?: boolean;
  parent?: SymbolNode;
  children: SymbolNode[];
  /** Which provider reported this declaration; "both" when the two agreed on it. */
  source: "lsp" | "ast" | "both";
}

export interface ImportBinding {
  /** The name as used in this file. */
  local: string;
  /** The name in the other module (differs for `import { A as B }`), or "default"/"*". */
  imported: string;
  module: string;
  line: number; // 0-based
  /** `export { local } from module` / `export * from module`: not a binding of this file's own scope. */
  reexport?: boolean;
}

export type SymbolIndexStatus =
  /** The provider answered for this language and the structure is believed complete. */
  | "complete"
  /** Symbols were extracted but some may be missing (syntax errors, unmodelled constructs). */
  | "partial"
  /** No provider can extract symbols for this file. */
  | "unsupported"
  /** A provider exists for this file, but every one that does failed. */
  | "error";

/** What one provider contributed to an index (or why it did not). */
export interface ProviderReport {
  state: "used" | "unavailable";
  status?: SymbolIndexStatus;
  /** Why it was unavailable. */
  reason?: string;
  /** It models this file type but broke on this file (as opposed to not supporting it). */
  failed?: boolean;
  /** Declarations it reported. */
  symbols?: number;
}

export interface SymbolIndex {
  uri: string;
  language: string;
  /** "merged": both providers answered and were reconciled (see reconcile.ts). */
  source: "lsp" | "ast" | "merged" | "none";
  /** For a merged index: the provider whose hierarchy and ranges win where the two disagree. */
  authority?: "lsp" | "ast";
  status: SymbolIndexStatus;
  roots: SymbolNode[];
  /** Every node in document order (parents before their children). */
  all: SymbolNode[];
  imports?: ImportBinding[];
  /** Why the status is not "complete": parse errors, unmodelled constructs, skipped providers. */
  diagnostics: string[];
  /** Observations about how the providers compared (declarations one omitted, range conflicts). */
  notes: string[];
  providers: { lsp: ProviderReport; ast: ProviderReport };
  lineCount: number;
  /** AST only: the parse tree contained syntax errors. */
  hasSyntaxErrors?: boolean;
  /** AST only: the language has dedicated extraction rules (not the generic table). */
  modelled?: boolean;
}

const UNAVAILABLE: ProviderReport = { state: "unavailable" };

export function emptyIndex(
  uri: string,
  language: string,
  lineCount: number,
  status: SymbolIndexStatus,
  diagnostics: string[],
): SymbolIndex {
  return {
    uri,
    language,
    source: "none",
    status,
    roots: [],
    all: [],
    diagnostics,
    notes: [],
    providers: { lsp: UNAVAILABLE, ast: UNAVAILABLE },
    lineCount,
  };
}

/** Sets parent links, qualified names and the document-order list for a tree of nodes. */
export function finalizeTree(
  roots: SymbolNode[],
  qualifier = ".",
): SymbolNode[] {
  const all: SymbolNode[] = [];
  const visit = (node: SymbolNode, parent?: SymbolNode) => {
    node.parent = parent;
    node.qualifiedName = parent
      ? `${parent.scopeName ?? parent.qualifiedName}${qualifier}${node.name}`
      : node.name;
    all.push(node);
    for (const child of node.children) visit(child, node);
  };
  for (const root of roots) visit(root);
  return all;
}

export function depthOf(node: SymbolNode): number {
  let d = 0;
  for (let p = node.parent; p; p = p.parent) d++;
  return d;
}
