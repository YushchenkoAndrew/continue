import type Parser from "web-tree-sitter";
import { CallbackInfo, SymbolNode } from "./types";

/**
 * Functions passed to a call at statement level: `suite("title", () => { … })`,
 * `router.get("/x", handler => …)`, `RSpec.describe "x" do … end`. They have no name of their own,
 * but they are how large parts of many files are organised, and language servers report them.
 *
 * Nothing here knows any framework. A callback is identified by what is called and by the text
 * arguments of that call, and by where the function literal is; the first two are how a reader
 * refers to it, the last is how two extractors can agree on it whatever they call it.
 */

type Node = Parser.SyntaxNode;

const CALL_TYPES = new Set([
  "call_expression", // TypeScript, JavaScript, Go
  "function_call_expression", // PHP
  "scoped_call_expression",
  "member_call_expression",
  "invocation_expression", // C#
  "call", // Python, Ruby, Lua
]);
const FUNCTION_LITERALS = new Set([
  "arrow_function",
  "function",
  "function_expression",
  "generator_function",
  "generator_function_expression",
  "func_literal", // Go
  "anonymous_function_creation_expression", // PHP
  "lambda_expression", // C#
  "anonymous_method_expression",
  "function_definition", // Lua, as an argument
  "lambda", // Python
]);
const ARGUMENT_WRAPPERS = new Set(["argument", "expression_list"]);
const EXPRESSION_WRAPPERS = new Set([
  "expression_statement",
  "global_statement",
  "await_expression",
  "unary_expression", // `void run(…)`
]);
const STRING_LITERAL = /string/;
const MAX_ARGS_CHARS = 150;
const MAX_CHAIN = 6;

export interface RawCallback extends CallbackInfo {
  /** The whole call, from the start of the statement's expression. */
  call: Node;
  fn: Node;
  body: Node | null;
  /** The function literal's own name (`suite("x", function named() {})`), when it has one. */
  ownName?: Node | null;
}

/** `a.b(args).c` → `a.b.c`: the names of a callee without what is passed on the way. */
function calleeName(text: string): string {
  let out = "";
  let depth = 0;
  for (const c of text) {
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}")
      depth = Math.max(0, depth - 1);
    else if (depth === 0) out += c;
  }
  return out.replace(/\s+/g, "");
}

export function unwrapExpression(node: Node): Node {
  let n = node;
  for (let i = 0; i < 4 && EXPRESSION_WRAPPERS.has(n.type); i++) {
    const inner = n.namedChild(0);
    if (!inner) break;
    n = inner;
  }
  return n;
}

function argumentNodes(args: Node | null): Node[] {
  if (!args) return [];
  return args.namedChildren.flatMap((a) =>
    ARGUMENT_WRAPPERS.has(a.type) ? argumentNodes(a) : [a],
  );
}

/** The callbacks passed to a call, and to the calls it is chained on, in source order. */
export function callbacksIn(statement: Node): RawCallback[] {
  const out: RawCallback[] = [];
  let call: Node | null = unwrapExpression(statement);
  for (let i = 0; call && i < MAX_CHAIN; i++) {
    if (!CALL_TYPES.has(call.type)) break;
    const argsNode = call.childForFieldName("arguments");
    const block = call.childForFieldName("block"); // Ruby: `call(args) do … end`
    const args = argumentNodes(argsNode);
    const until = argsNode ?? block;
    const callee = calleeName(
      until ? call.text.slice(0, until.startIndex - call.startIndex) : "",
    );
    const label = args
      .filter((a) => STRING_LITERAL.test(a.type))
      .map((a) => a.text)
      .join(", ");
    const functions = args.filter((a) => FUNCTION_LITERALS.has(a.type));
    if (block) functions.push(block);
    if (callee) {
      for (const fn of functions) {
        out.push({
          callee,
          label: label.slice(0, MAX_ARGS_CHARS) || undefined,
          call,
          fn,
          body:
            fn.childForFieldName("body") ??
            fn.namedChildren.find((c) => c.type === "block") ??
            null,
          ownName: fn.childForFieldName("name"),
        });
      }
    }
    // `a(f).b(g)`: the call the callee is a member of
    const target: Node | null =
      call.childForFieldName("function") ??
      call.childForFieldName("object") ??
      call.childForFieldName("receiver");
    call = target?.childForFieldName("object") ?? target;
  }
  return out.reverse();
}

/** The function literal of `(function () { … })()` and `(() => { … })()`. */
export function immediatelyInvoked(statement: Node): Node | undefined {
  const call = unwrapExpression(statement);
  if (!CALL_TYPES.has(call.type)) return undefined;
  let f = call.childForFieldName("function");
  while (f?.type === "parenthesized_expression") f = f.namedChild(0);
  return f && FUNCTION_LITERALS.has(f.type) ? f : undefined;
}

export function callbackSymbolName(c: CallbackInfo): string {
  return `${c.callee}(${(c.label ?? "").replace(/\s+/g, " ")}) callback`;
}

/** The parts of a name in the form language servers use for callbacks. */
export function parseCallbackName(name: string): CallbackInfo | undefined {
  const m = /^([^\s(]+)\(([\s\S]*)\) callback$/.exec(name);
  return m ? { callee: m[1], label: m[2] || undefined } : undefined;
}

/**
 * Inside another callback only the blocks a reader would look up are declarations: those with a
 * text argument, or passed to a plain function. `items.forEach(…)` in there is just code.
 */
export function isNestedDeclaration(c: CallbackInfo): boolean {
  return !!c.label || !/[.:>]/.test(c.callee);
}

const normalizeText = (s: string) =>
  s.replace(/["'`]/g, "").replace(/\s+/g, " ").trim();

/** Do two callbacks go by the same call and text, however their quotes and spacing are written? */
export function sameCallback(a?: CallbackInfo, b?: CallbackInfo): boolean {
  if (!a || !b) return false;
  const la = normalizeText(a.label ?? "");
  const lb = normalizeText(b.label ?? "");
  // servers cut long names and mark it
  const cut = (long: string, short: string) =>
    /(\.\.\.|…)$/.test(short) &&
    long.startsWith(short.replace(/(\.\.\.|…)$/, ""));
  return a.callee === b.callee && (la === lb || cut(la, lb) || cut(lb, la));
}

/** How well `query` names this callback: 2 its text or the whole call, 1 only what is called. */
export function callbackMatch(node: SymbolNode, query: string): 0 | 1 | 2 {
  const c = node.callback;
  if (!c) return 0;
  const q = normalizeText(query.replace(/\s+callback$/, "")).toLowerCase();
  if (!q) return 0;
  const callee = c.callee.toLowerCase();
  const label = normalizeText(c.label ?? "").toLowerCase();
  if (label && (q === label || q === `${callee}(${label})`)) return 2;
  if (q === callee || q === `${callee}()`) return label ? 1 : 2;
  return 0;
}
