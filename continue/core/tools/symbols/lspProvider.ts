import type { IDE, LanguageQueryDocumentSymbol } from "../..";
import { hashText, withoutBom } from "../../util/textHash";
import { isNestedDeclaration, parseCallbackName } from "./callbacks";
import { leadingCommentStart } from "./comments";
import {
  emptyIndex,
  finalizeTree,
  SymbolIndex,
  SymbolKindName,
  SymbolNode,
} from "./types";

/**
 * Document symbols from the IDE's language providers (VS Code: any language extension that
 * registers a DocumentSymbolProvider, so no particular language is assumed).
 *
 * The providers' tree is kept as it is. Three things are normalised so the result is comparable
 * with the AST provider's:
 *  - symbol kinds become SymbolKindName;
 *  - declarations local to a function body are dropped (the index describes what other code can
 *    refer to: top-level declarations and members, not locals);
 *  - a function passed to a call is reported as `call("text") callback`; it is recognised as such,
 *    and one that contains further callbacks keeps what it declares (see callbacks.ts);
 *  - the doc comment directly above a declaration is recorded as `docStartLine`.
 */

// vscode.SymbolKind
const KIND_BY_NUMBER: Record<number, SymbolKindName | undefined> = {
  1: "module",
  2: "namespace",
  3: "module",
  4: "class",
  5: "method",
  6: "property",
  7: "property",
  8: "constructor",
  9: "enum",
  10: "interface",
  11: "function",
  12: "variable",
  13: "constant",
  14: "variable",
  15: "variable",
  16: "variable",
  17: "variable",
  18: "variable",
  19: "property",
  20: "variable",
  21: "enumMember",
  22: "struct",
  23: "other",
  24: "function",
  25: undefined, // type parameter: not a declaration worth indexing
};

const LOCAL_SCOPES = new Set<SymbolKindName>([
  "function",
  "method",
  "constructor",
  "accessor",
]);
// What a variable / object literal / property may contain. Only callable members count (the
// syntax-tree provider indexes the same: plain data properties of an object literal are not
// declarations other code refers to); anything else under a value is local to it.
const OBJECT_MEMBER_KINDS = new Set<SymbolKindName>(["method"]);

/** A function that starts its own statement or binding, not one passed as an argument. */
const DECLARED_FUNCTION =
  /^(export\b|default\b|async\s+function\b.*|function\b.*|[\w$]+\s*[:=(])/;

function isMemberCall(
  sym: LanguageQueryDocumentSymbol,
  callee: string,
  lines: string[],
): boolean {
  const before = (lines[sym.range.startLine] ?? "").slice(
    0,
    sym.range.startCharacter,
  );
  const at = before.lastIndexOf(callee);
  return at > 0 && before[at - 1] === ".";
}

/** The line up to and including the start of the symbol, to tell an argument from a statement. */
function declarationText(
  sym: LanguageQueryDocumentSymbol,
  lines: string[],
): string {
  const line = lines[sym.range.startLine] ?? "";
  const before = line.slice(0, sym.range.startCharacter).trimEnd();
  // something is open or listed before it on the line: it is an argument
  return /[(,]$/.test(before) ? "" : line.slice(sym.range.startCharacter);
}

const REQUEST_TIMEOUT_MS = 8000;

/** Providers differ in how they spell a name: quoted string keys, "get foo" for accessors. */
function normalizeName(raw: string): { name: string; detail?: string } {
  let name = raw.trim();
  let detail: string | undefined;
  const accessor = /^(get|set)\s+(?=\S)/.exec(name);
  if (accessor) {
    name = name.slice(accessor[0].length);
    detail = accessor[1] === "get" ? "getter" : "setter";
  }
  if (/^(["'`]).*\1$/.test(name)) name = name.slice(1, -1);
  return { name, detail };
}

function toNode(
  sym: LanguageQueryDocumentSymbol,
  lines: string[],
  inCallback = false,
): SymbolNode | undefined {
  const kind = KIND_BY_NUMBER[sym.kind];
  const normalized = normalizeName(sym.name);
  const name = normalized.name;
  if (!kind || !name || name.startsWith("<")) return undefined;

  const range = {
    startLine: sym.range.startLine,
    startColumn: sym.range.startCharacter,
    endLine: sym.range.endLine,
    endColumn: sym.range.endCharacter,
  };
  const selectionRange = {
    startLine: sym.selectionRange.startLine,
    startColumn: sym.selectionRange.startCharacter,
    endLine: sym.selectionRange.endLine,
    endColumn: sym.selectionRange.endCharacter,
  };
  const head = (lines[selectionRange.startLine] ?? "").trim();
  // Kinds are the provider's: some servers label a type alias or an arrow-function property with
  // a generic kind. Names, nesting and ranges are what the tools rely on.

  const callback = kind === "function" ? parseCallbackName(name) : undefined;
  if (
    callback &&
    inCallback &&
    // the server names `[a].each(f)` by its last part: the text says it was a member call
    (!isNestedDeclaration(callback) ||
      (!callback.label && isMemberCall(sym, callback.callee, lines)))
  )
    return undefined;

  let children: SymbolNode[] = [];
  // Which of a function's children are callbacks decides whether it is a scope or plain code. A
  // named function passed to a call has lost its call, so every function is looked at.
  const mayBeScope =
    kind === "function" &&
    sym.children.some((c) => parseCallbackName(normalizeName(c.name).name));
  for (const child of sym.children) {
    const childKind = KIND_BY_NUMBER[child.kind];
    if (mayBeScope) {
      const node = toNode(child, lines, true);
      if (node) children.push(node);
      continue;
    }
    if (LOCAL_SCOPES.has(kind)) continue; // locals of a function body
    if (
      (kind === "variable" || kind === "constant" || kind === "property") &&
      !(childKind && OBJECT_MEMBER_KINDS.has(childKind))
    ) {
      continue;
    }
    const node = toNode(child, lines);
    if (node) children.push(node);
  }
  if (mayBeScope) {
    // `function build() { suite("x", () => {}) }` is a declared function: its locals stay out
    const passedToCall =
      !!callback || !DECLARED_FUNCTION.test(declarationText(sym, lines));
    if (!passedToCall || !children.some((c) => c.callback)) children = [];
  }
  return {
    name,
    qualifiedName: name,
    kind,
    range,
    selectionRange,
    docStartLine: leadingCommentStart(lines, range.startLine),
    signature: head.length > 160 ? `${head.slice(0, 160)}…` : head,
    detail:
      normalized.detail ?? (sym.detail || (callback ? "callback" : undefined)),
    ...(callback ? { callback, functionRange: range } : {}),
    children,
    source: "lsp",
  };
}

export type LspOutcome =
  | { ok: true; index: SymbolIndex }
  | {
      ok: false;
      reason: string;
      /** A provider exists but did not deliver (timeout, error, another version of the text). */
      failed?: boolean;
    };

export async function extractWithLanguageServer(
  ide: IDE,
  uri: string,
  language: string,
  content: string,
): Promise<LspOutcome> {
  if (!ide.languageQuery) {
    return { ok: false, reason: "this IDE exposes no language provider API" };
  }
  let res;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), REQUEST_TIMEOUT_MS);
    });
    const answer = await Promise.race([
      ide.languageQuery({
        kind: "documentSymbols",
        filepath: uri,
        line: 0,
        character: 0,
      }),
      timeout,
    ]);
    if (answer === "timeout")
      return {
        ok: false,
        failed: true,
        reason: "the language server did not answer in time",
      };
    res = answer;
  } catch (e) {
    return {
      ok: false,
      failed: true,
      reason: `language provider error: ${e instanceof Error ? e.message : String(e)}`,
    };
  } finally {
    clearTimeout(timer);
  }
  if (!res.supported || !res.symbols) {
    return {
      ok: false,
      reason: res.message ?? "no document symbol provider answered",
    };
  }
  // The answer is only valid for the exact text the tool read. The editor reports a hash of the
  // snapshot it computed the symbols for; a different hash means an edit, a different encoding
  // or a different document, and its ranges must not be applied to this text.
  const text = withoutBom(content);
  if (res.textHash === undefined || res.textHash !== hashText(text)) {
    return {
      ok: false,
      failed: true,
      reason:
        "the language server computed symbols for a different version of the document than the text read",
    };
  }

  const lines = text.split(/\r?\n/);
  const roots: SymbolNode[] = [];
  for (const sym of res.symbols) {
    const node = toNode(sym, lines);
    if (node) roots.push(node);
  }
  const index = emptyIndex(uri, language, lines.length, "complete", []);
  index.source = "lsp";
  index.roots = roots;
  index.all = finalizeTree(roots);
  return { ok: true, index };
}
