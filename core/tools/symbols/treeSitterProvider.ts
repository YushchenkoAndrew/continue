import type Parser from "web-tree-sitter";
import {
  getFullLanguageName,
  getParserForFile,
  LanguageName,
} from "../../util/treeSitter";
import {
  callbacksIn,
  callbackSymbolName,
  immediatelyInvoked,
  isNestedDeclaration,
  unwrapExpression,
} from "./callbacks";
import { leadingCommentStart } from "./comments";
import {
  emptyIndex,
  finalizeTree,
  ImportBinding,
  SymbolIndex,
  SymbolKindName,
  SymbolNode,
  SymbolRange,
} from "./types";

/**
 * Symbols from a real syntax tree (tree-sitter, already bundled with the extension; no new
 * dependency). Nothing here is regex over source text: every declaration comes from a node of the
 * parse tree, so formatting (wrapped parameter lists, comments, strings, template literals,
 * braces anywhere) cannot hide a declaration.
 *
 * Rules are written per language family from the grammars' actual node shapes:
 *   TypeScript / TSX / JavaScript, Python, Go, Rust, Java.
 * Other grammars the extension bundles use a generic declaration table and are reported as
 * `partial` ("generic extraction") because their member structure is not modelled.
 *
 * Declarations local to function bodies are not indexed (same policy as the language-server
 * provider): the index describes what other code can refer to. Callbacks passed to a call at
 * statement level are declarations too, and one that contains further callbacks is a scope of its
 * own (a suite, a group of routes), so what it declares is indexed below it.
 */

type Node = Parser.SyntaxNode;

const MAX_CHARS = 3_000_000;
const SIGNATURE_MAX = 240;
const MAX_PARSE_DIAGNOSTICS = 5;

interface Ctx {
  lines: string[];
  language: LanguageName;
  imports: ImportBinding[];
  /** Declaration-shaped nodes no rule handled: the extraction does not understand them. */
  unhandled: { type: string; line: number }[];
  /** How many callbacks the walk is inside of. */
  callbackDepth: number;
}

// A node whose type says "declaration" but that no rule extracted is evidence the rules do not
// cover the file, however cleanly it parsed. Types that are declarations in the grammar's sense
// but never carry a name other code refers to are listed as ignorable.
const DECLARATION_SHAPED =
  /(_declaration|_definition|_signature|_item|_specifier|_initializer)$/;
const IGNORABLE = new Set([
  "import_declaration",
  "package_declaration",
  "use_declaration",
  "import_statement",
  "export_statement",
  "index_signature",
  "call_signature",
  "construct_signature",
  "class_static_block",
  "attribute_item",
  "inner_attribute_item",
  "extern_crate_declaration",
  "static_initializer",
  "export_specifier",
  "import_specifier",
]);

function noteUnhandled(ctx: Ctx, node: Node): void {
  if (!DECLARATION_SHAPED.test(node.type) || IGNORABLE.has(node.type)) return;
  if (ctx.unhandled.length < 50)
    ctx.unhandled.push({ type: node.type, line: node.startPosition.row + 1 });
}

// ---------- shared helpers ----------

function rangeOf(start: Node, end: Node = start): SymbolRange {
  return {
    startLine: start.startPosition.row,
    startColumn: start.startPosition.column,
    endLine: end.endPosition.row,
    endColumn: end.endPosition.column,
  };
}

function selectionOf(n: Node): SymbolRange {
  return rangeOf(n);
}

function stripQuotes(s: string): string {
  return s.replace(/^["'`]|["'`]$/g, "");
}

/** Source text from the start of `from` up to the start of `until` (or the end of `from`). */
function head(ctx: Ctx, from: Node, until?: Node | null): string {
  const startRow = from.startPosition.row;
  const endRow = until ? until.startPosition.row : from.endPosition.row;
  const endCol = until ? until.startPosition.column : from.endPosition.column;
  const rows: string[] = [];
  for (let r = startRow; r <= endRow && rows.length < 12; r++) {
    let line = ctx.lines[r] ?? "";
    if (r === endRow) line = line.slice(0, endCol);
    if (r === startRow) line = line.slice(from.startPosition.column);
    rows.push(line.trim());
  }
  const text = rows
    .join(" ")
    .replace(/\s+/g, " ")
    .replace(/[\s{;:]+$/, "")
    .trim();
  return text.length > SIGNATURE_MAX
    ? `${text.slice(0, SIGNATURE_MAX)}…`
    : text;
}

interface MakeOpts {
  /** Where the declaration starts (decorators, `export`, attributes); defaults to `decl`. */
  outerStart?: Node;
  outerEnd?: Node;
  nameNode?: Node | null;
  signatureUntil?: Node | null;
  signatureOnly?: boolean;
  detail?: string;
  exported?: boolean;
  scopeName?: string;
}

function make(
  ctx: Ctx,
  decl: Node,
  name: string,
  kind: SymbolKindName,
  opts: MakeOpts = {},
): SymbolNode {
  const start = opts.outerStart ?? decl;
  const range = rangeOf(start, opts.outerEnd ?? opts.outerStart ?? decl);
  // the declaration's own end wins when the outer node is only a prefix
  if (!opts.outerEnd && start !== decl) {
    range.endLine = decl.endPosition.row;
    range.endColumn = decl.endPosition.column;
  }
  return {
    name,
    qualifiedName: name,
    kind,
    range,
    selectionRange: opts.nameNode ? selectionOf(opts.nameNode) : undefined,
    docStartLine: leadingCommentStart(ctx.lines, range.startLine),
    signature: head(ctx, decl, opts.signatureUntil),
    detail: opts.detail,
    signatureOnly: opts.signatureOnly || undefined,
    exported: opts.exported || undefined,
    scopeName: opts.scopeName,
    children: [],
    source: "ast",
  };
}

function field(n: Node, f: string): Node | null {
  return n.childForFieldName(f);
}

/** Nodes of `parent` in order, with the run of `attrType` siblings directly before each. */
function* withLeading(
  parent: Node,
  attrTypes: Set<string>,
): Generator<{ node: Node; first: Node }> {
  let pending: Node[] = [];
  for (const c of parent.namedChildren) {
    if (attrTypes.has(c.type)) {
      pending.push(c);
      continue;
    }
    if (
      c.type === "comment" ||
      c.type === "line_comment" ||
      c.type === "block_comment"
    )
      continue;
    yield { node: c, first: pending[0] ?? c };
    pending = [];
  }
}

const MAX_CALLBACK_DEPTH = 8;

/** Adds the callbacks of a statement; `walk` lists the declarations of a callback's body. */
function addCallbacks(
  ctx: Ctx,
  statement: Node,
  out: SymbolNode[],
  walk: (body: Node, children: SymbolNode[]) => void,
): void {
  if (ctx.callbackDepth >= MAX_CALLBACK_DEPTH) return;
  for (const c of callbacksIn(statement)) {
    const info = { callee: c.callee, label: c.label };
    if (ctx.callbackDepth > 0 && !c.ownName && !isNestedDeclaration(info))
      continue;
    const n = make(
      ctx,
      c.call,
      c.ownName?.text ?? callbackSymbolName(info),
      "function",
      {
        nameNode: c.ownName ?? c.call.namedChild(0),
        outerStart: statement,
        outerEnd: c.call,
        signatureUntil: c.body,
        detail: "callback",
      },
    );
    n.callback = info;
    n.functionRange = rangeOf(c.fn);
    if (c.ownName) n.aliases = [callbackSymbolName(info)];
    if (c.body) {
      const children: SymbolNode[] = [];
      ctx.callbackDepth++;
      walk(c.body, children);
      ctx.callbackDepth--;
      // without callbacks of its own it is an ordinary function: its locals are not declarations
      if (children.some((x) => x.callback)) n.children = children;
    }
    out.push(n);
  }
}

// ---------- TypeScript / TSX / JavaScript ----------

const TS_FUNCTION_VALUES = new Set([
  "arrow_function",
  "function",
  "function_expression",
  "generator_function",
  "generator_function_expression",
]);
const TS_CLASS_TYPES = new Set([
  "class_declaration",
  "abstract_class_declaration",
  "class",
  "class_expression",
]);

/** The identifiers a destructuring pattern binds. */
function bindingNames(pattern: Node, depth = 0): Node[] {
  if (depth > 6) return [];
  switch (pattern.type) {
    case "identifier":
    case "shorthand_property_identifier_pattern":
      return [pattern];
    case "pair_pattern": {
      const v = field(pattern, "value");
      return v ? bindingNames(v, depth + 1) : [];
    }
    case "assignment_pattern": {
      const l = field(pattern, "left");
      return l ? bindingNames(l, depth + 1) : [];
    }
    case "object_assignment_pattern": {
      const l = field(pattern, "left");
      return l ? bindingNames(l, depth + 1) : [];
    }
    case "object_pattern":
    case "array_pattern":
    case "rest_pattern":
    case "tuple_pattern":
    case "list_pattern":
    case "pattern_list":
    case "list_splat_pattern":
      return pattern.namedChildren.flatMap((c) => bindingNames(c, depth + 1));
    default:
      return [];
  }
}

function tsMemberName(n: Node | null): string | undefined {
  if (!n) return undefined;
  const t = n.text;
  return n.type === "string" ? stripQuotes(t) : t;
}

function tsStatements(ctx: Ctx, parent: Node, out: SymbolNode[]): void {
  for (const child of parent.namedChildren) tsStatement(ctx, child, out);
}

function tsStatement(ctx: Ctx, node: Node, out: SymbolNode[]): void {
  switch (node.type) {
    case "export_statement": {
      const decl = field(node, "declaration");
      if (decl) {
        tsDeclaration(ctx, decl, node, out, true);
        return;
      }
      const value = field(node, "value"); // export default <expression>
      if (
        value &&
        (TS_CLASS_TYPES.has(value.type) || TS_FUNCTION_VALUES.has(value.type))
      ) {
        tsDeclaration(ctx, value, node, out, true, "default");
      }
      return;
    }
    case "ambient_declaration": {
      const inner = node.namedChildren.find((c) => c.type !== "comment");
      if (inner) tsDeclaration(ctx, inner, node, out, false);
      return;
    }
    case "expression_statement": {
      const inner = node.namedChild(0);
      if (
        inner &&
        (inner.type === "internal_module" || inner.type === "module")
      ) {
        tsDeclaration(ctx, inner, node, out, false);
        return;
      }
      const expr = unwrapExpression(node);
      if (expr.type === "assignment_expression") {
        tsAssignment(ctx, node, expr, out);
        return;
      }
      // the body of an immediately invoked function is where such a file declares things
      const invoked = immediatelyInvoked(node);
      const body = invoked && field(invoked, "body");
      if (body && ctx.callbackDepth === 0) {
        tsStatements(ctx, body, out);
        return;
      }
      addCallbacks(ctx, node, out, (b, children) =>
        tsStatements(ctx, b, children),
      );
      return;
    }
    default:
      tsDeclaration(ctx, node, node, out, false);
  }
}

/** `exports.create = function () {}`, `Foo.prototype.bar = () => …`: a function with a name. */
function tsAssignment(
  ctx: Ctx,
  statement: Node,
  expr: Node,
  out: SymbolNode[],
): void {
  const left = field(expr, "left");
  const right = field(expr, "right");
  if (!left || !right) return;
  const isClass = TS_CLASS_TYPES.has(right.type);
  if (!isClass && !TS_FUNCTION_VALUES.has(right.type)) return;
  const nameNode = field(left, "property") ?? left;
  if (!/identifier$/.test(nameNode.type)) return; // a[b] = …
  const body = field(right, "body");
  const n = make(
    ctx,
    statement,
    nameNode.text,
    isClass ? "class" : "function",
    {
      nameNode,
      signatureUntil: body,
      detail: isClass ? undefined : "function value",
    },
  );
  n.functionRange = rangeOf(right);
  const full = left.text.replace(/\s+/g, "");
  if (full !== nameNode.text) n.aliases = [full];
  if (isClass) tsClassBody(ctx, body, n);
  out.push(n);
}

function tsDeclaration(
  ctx: Ctx,
  node: Node,
  outer: Node,
  out: SymbolNode[],
  exported: boolean,
  fallbackName?: string,
): void {
  const nameNode = field(node, "name");
  const name = nameNode?.text ?? fallbackName;
  const body = field(node, "body");
  switch (node.type) {
    case "class_declaration":
    case "abstract_class_declaration":
    case "class":
    case "class_expression": {
      if (!name) return;
      const n = make(ctx, node, name, "class", {
        outerStart: outer,
        outerEnd: outer,
        nameNode,
        signatureUntil: body,
        exported,
      });
      if (node.type === "abstract_class_declaration") n.detail = "abstract";
      tsClassBody(ctx, body, n);
      out.push(n);
      return;
    }
    case "interface_declaration": {
      if (!name) return;
      const n = make(ctx, node, name, "interface", {
        outerStart: outer,
        outerEnd: outer,
        nameNode,
        signatureUntil: body,
        exported,
      });
      if (body) {
        for (const m of body.namedChildren) {
          if (m.type !== "property_signature" && m.type !== "method_signature")
            continue;
          const mn = field(m, "name");
          const mName = tsMemberName(mn);
          if (!mName) continue;
          n.children.push(
            make(
              ctx,
              m,
              mName,
              m.type === "method_signature" ? "method" : "property",
              {
                nameNode: mn,
                signatureOnly: m.type === "method_signature",
              },
            ),
          );
        }
      }
      out.push(n);
      return;
    }
    case "type_alias_declaration": {
      if (!name) return;
      out.push(
        make(ctx, node, name, "type", {
          outerStart: outer,
          outerEnd: outer,
          nameNode,
          signatureUntil: field(node, "value"),
          exported,
        }),
      );
      return;
    }
    case "enum_declaration": {
      if (!name) return;
      const n = make(ctx, node, name, "enum", {
        outerStart: outer,
        outerEnd: outer,
        nameNode,
        signatureUntil: body,
        exported,
      });
      if (body) {
        for (const m of body.namedChildren) {
          const mn = m.type === "enum_assignment" ? field(m, "name") : m;
          const mName = tsMemberName(mn);
          if (!mName || m.type === "comment") continue;
          n.children.push(make(ctx, m, mName, "enumMember", { nameNode: mn }));
        }
      }
      out.push(n);
      return;
    }
    case "function_declaration":
    case "generator_function_declaration":
    case "function_signature":
    case "function":
    case "function_expression":
    case "generator_function":
    case "arrow_function": {
      if (!name) return;
      const isSig = node.type === "function_signature";
      out.push(
        make(ctx, node, name, "function", {
          outerStart: outer,
          outerEnd: outer,
          nameNode,
          signatureUntil: body,
          signatureOnly: isSig,
          detail: isSig ? "overload signature" : undefined,
          exported,
        }),
      );
      return;
    }
    case "lexical_declaration":
    case "variable_declaration": {
      const declarators = node.namedChildren.filter(
        (c) => c.type === "variable_declarator",
      );
      const isConst = node.child(0)?.type === "const";
      for (const d of declarators) {
        const dn = field(d, "name");
        if (!dn) continue;
        const value = field(d, "value");
        const whole = declarators.length === 1;
        if (dn.type !== "identifier") {
          // `const { a, b: c } = x` declares a and c; each is its own symbol on the same lines
          for (const bound of bindingNames(dn)) {
            out.push(
              make(
                ctx,
                whole ? node : d,
                bound.text,
                isConst ? "constant" : "variable",
                {
                  outerStart: whole ? outer : d,
                  outerEnd: whole ? outer : d,
                  nameNode: bound,
                  exported,
                  signatureUntil: value,
                  detail: "destructured",
                },
              ),
            );
          }
          continue;
        }
        const o: MakeOpts = {
          outerStart: whole ? outer : d,
          outerEnd: whole ? outer : d,
          nameNode: dn,
          exported,
        };
        if (value && TS_FUNCTION_VALUES.has(value.type)) {
          out.push(
            make(ctx, whole ? node : d, dn.text, "function", {
              ...o,
              signatureUntil: field(value, "body"),
              detail: "function value",
            }),
          );
        } else if (value && TS_CLASS_TYPES.has(value.type)) {
          const cn = make(ctx, whole ? node : d, dn.text, "class", {
            ...o,
            signatureUntil: field(value, "body"),
          });
          tsClassBody(ctx, field(value, "body"), cn);
          out.push(cn);
        } else {
          const vn = make(
            ctx,
            whole ? node : d,
            dn.text,
            isConst ? "constant" : "variable",
            {
              ...o,
              signatureUntil: value && value.type === "object" ? value : null,
            },
          );
          if (value && value.type === "object")
            tsObjectMembers(ctx, value, vn, 0);
          out.push(vn);
        }
      }
      return;
    }
    case "internal_module":
    case "module": {
      if (!name) return;
      const n = make(ctx, node, stripQuotes(name), "namespace", {
        outerStart: outer,
        outerEnd: outer,
        nameNode,
        signatureUntil: body,
        exported,
      });
      if (body) tsStatements(ctx, body, n.children);
      out.push(n);
      return;
    }
    default:
      noteUnhandled(ctx, node);
      return;
  }
}

function tsObjectMembers(
  ctx: Ctx,
  obj: Node,
  parent: SymbolNode,
  depth: number,
): void {
  for (const m of obj.namedChildren) {
    if (m.type === "method_definition") {
      const mn = field(m, "name");
      const name = tsMemberName(mn);
      if (name)
        parent.children.push(
          make(ctx, m, name, "method", {
            nameNode: mn,
            signatureUntil: field(m, "body"),
          }),
        );
    } else if (m.type === "pair") {
      const key = field(m, "key");
      const value = field(m, "value");
      const name = tsMemberName(key);
      if (!name || !value) continue;
      if (TS_FUNCTION_VALUES.has(value.type)) {
        parent.children.push(
          make(ctx, m, name, "method", {
            nameNode: key,
            signatureUntil: field(value, "body"),
            detail: "function value",
          }),
        );
      } else if (value.type === "object" && depth < 3) {
        const child = make(ctx, m, name, "property", {
          nameNode: key,
          signatureUntil: value,
        });
        tsObjectMembers(ctx, value, child, depth + 1);
        if (child.children.length > 0) parent.children.push(child);
      }
    }
  }
}

function tsClassBody(ctx: Ctx, body: Node | null, cls: SymbolNode): void {
  if (!body) return;
  // In TypeScript's grammar a member's decorators are siblings that precede it in the class body,
  // not part of the member's node. They belong to the declaration the reader wants to see.
  for (const { node: m, first } of withLeading(body, new Set(["decorator"]))) {
    const nameNode = field(m, "name") ?? field(m, "property");
    const name = tsMemberName(nameNode);
    switch (m.type) {
      case "method_definition": {
        if (!name) break;
        let accessor: "get" | "set" | undefined;
        for (const c of m.children) {
          if (nameNode && c.equals(nameNode)) break;
          if (c.type === "get" || c.type === "set") accessor = c.type;
        }
        const isCtor = name === "constructor" && !accessor;
        const node = make(
          ctx,
          m,
          name,
          isCtor ? "constructor" : accessor ? "accessor" : "method",
          {
            outerStart: first,
            nameNode,
            signatureUntil: field(m, "body"),
            detail: accessor
              ? accessor === "get"
                ? "getter"
                : "setter"
              : undefined,
          },
        );
        cls.children.push(node);
        if (isCtor) tsParameterProperties(ctx, field(m, "parameters"), cls);
        break;
      }
      case "method_signature":
      case "abstract_method_signature": {
        if (!name) break;
        cls.children.push(
          make(
            ctx,
            m,
            name,
            name === "constructor" ? "constructor" : "method",
            {
              outerStart: first,
              nameNode,
              signatureOnly: true,
              detail:
                m.type === "abstract_method_signature"
                  ? "abstract"
                  : "overload signature",
            },
          ),
        );
        break;
      }
      case "public_field_definition":
      case "field_definition": {
        if (!name) break;
        const value = field(m, "value");
        const fn = value && TS_FUNCTION_VALUES.has(value.type);
        cls.children.push(
          make(ctx, m, name, fn ? "method" : "property", {
            outerStart: first,
            nameNode,
            signatureUntil: fn ? field(value!, "body") : value,
            detail: fn ? "arrow-function property" : undefined,
          }),
        );
        break;
      }
      default:
        noteUnhandled(ctx, m); // static blocks and index signatures are ignorable
        break;
    }
  }
}

/** `constructor(private readonly repo: Repository<X>)` declares a property named `repo`. */
function tsParameterProperties(
  ctx: Ctx,
  params: Node | null,
  cls: SymbolNode,
): void {
  if (!params) return;
  for (const p of params.namedChildren) {
    if (p.type !== "required_parameter" && p.type !== "optional_parameter")
      continue;
    const isProp = p.children.some(
      (c) =>
        c.type === "accessibility_modifier" ||
        c.type === "readonly" ||
        c.type === "override_modifier",
    );
    if (!isProp) continue;
    const pattern = field(p, "pattern");
    if (!pattern || pattern.type !== "identifier") continue;
    cls.children.push(
      make(ctx, p, pattern.text, "property", {
        nameNode: pattern,
        detail: "parameter property",
      }),
    );
  }
}

function tsImports(ctx: Ctx, root: Node): void {
  for (const node of root.namedChildren) {
    if (node.type === "import_statement") {
      const src = field(node, "source");
      if (!src) continue;
      const module = stripQuotes(src.text);
      const line = node.startPosition.row;
      const clause = node.namedChildren.find((c) => c.type === "import_clause");
      if (!clause) continue; // side-effect import
      for (const c of clause.namedChildren) {
        if (c.type === "identifier")
          ctx.imports.push({
            local: c.text,
            imported: "default",
            module,
            line,
          });
        else if (c.type === "namespace_import") {
          const id = c.namedChildren.find((x) => x.type === "identifier");
          if (id)
            ctx.imports.push({ local: id.text, imported: "*", module, line });
        } else if (c.type === "named_imports") {
          for (const s of c.namedChildren) {
            if (s.type !== "import_specifier") continue;
            const nm = field(s, "name")?.text;
            const alias = field(s, "alias")?.text;
            if (nm)
              ctx.imports.push({
                local: alias ?? nm,
                imported: nm,
                module,
                line,
              });
          }
        }
      }
    } else if (node.type === "export_statement") {
      const src = field(node, "source");
      if (!src) continue;
      const module = stripQuotes(src.text);
      const line = node.startPosition.row;
      const clause = node.namedChildren.find((c) => c.type === "export_clause");
      if (!clause) {
        ctx.imports.push({
          local: "*",
          imported: "*",
          module,
          line,
          reexport: true,
        });
        continue;
      }
      for (const s of clause.namedChildren) {
        if (s.type !== "export_specifier") continue;
        const nm = field(s, "name")?.text;
        const alias = field(s, "alias")?.text;
        if (nm)
          ctx.imports.push({
            local: alias ?? nm,
            imported: nm,
            module,
            line,
            reexport: true,
          });
      }
    }
  }
}

// ---------- Python ----------

function pyStatements(
  ctx: Ctx,
  block: Node,
  out: SymbolNode[],
  inClass: boolean,
): void {
  for (const child of block.namedChildren)
    pyStatement(ctx, child, child, out, inClass);
}

function pyStatement(
  ctx: Ctx,
  node: Node,
  outer: Node,
  out: SymbolNode[],
  inClass: boolean,
): void {
  switch (node.type) {
    case "decorated_definition": {
      const def = field(node, "definition");
      if (def) pyStatement(ctx, def, node, out, inClass);
      return;
    }
    case "class_definition": {
      const nameNode = field(node, "name");
      if (!nameNode) return;
      const body = field(node, "body");
      const n = make(ctx, node, nameNode.text, "class", {
        outerStart: outer,
        outerEnd: outer,
        nameNode,
        signatureUntil: body,
      });
      if (body) pyStatements(ctx, body, n.children, true);
      out.push(n);
      return;
    }
    case "function_definition": {
      const nameNode = field(node, "name");
      if (!nameNode) return;
      const name = nameNode.text;
      const kind: SymbolKindName = inClass
        ? name === "__init__"
          ? "constructor"
          : "method"
        : "function";
      const decorated =
        outer !== node
          ? outer.namedChildren
              .filter((c) => c.type === "decorator")
              .map((d) => d.text)
          : [];
      const prop = decorated.some((d) =>
        /^@property\b|\.setter\b|\.getter\b/.test(d),
      );
      out.push(
        make(ctx, node, name, prop ? "accessor" : kind, {
          outerStart: outer,
          outerEnd: outer,
          nameNode,
          signatureUntil: field(node, "body"),
          detail: prop ? "property" : undefined,
        }),
      );
      return;
    }
    case "expression_statement": {
      const a = node.namedChild(0);
      if (!a || a.type !== "assignment") {
        // `register("x", lambda event: …)`: a lambda has no statements, so nothing is below it
        addCallbacks(ctx, node, out, () => {});
        return;
      }
      const left = field(a, "left");
      if (!left) return;
      const targets = left.type === "identifier" ? [left] : bindingNames(left);
      for (const t of targets) {
        const upper = /^[A-Z][A-Z0-9_]*$/.test(t.text);
        out.push(
          make(
            ctx,
            a,
            t.text,
            inClass ? "property" : upper ? "constant" : "variable",
            {
              outerStart: node,
              outerEnd: node,
              nameNode: t,
              signatureUntil: field(a, "right"),
            },
          ),
        );
      }
      return;
    }
    case "if_statement":
    case "try_statement":
    case "with_statement":
    case "elif_clause":
    case "else_clause":
    case "except_clause":
    case "finally_clause":
      // declarations under a condition / try are still module or class members
      for (const c of node.namedChildren) {
        if (c.type === "block") pyStatements(ctx, c, out, inClass);
        else if (/_clause$/.test(c.type)) pyStatement(ctx, c, c, out, inClass);
      }
      return;
    default:
      if (node.type === "type_alias_statement")
        ctx.unhandled.push({
          type: node.type,
          line: node.startPosition.row + 1,
        });
      else noteUnhandled(ctx, node);
      return;
  }
}

function pyImports(ctx: Ctx, root: Node): void {
  for (const node of root.namedChildren) {
    const line = node.startPosition.row;
    if (node.type === "import_from_statement") {
      const mod = field(node, "module_name");
      if (!mod) continue;
      for (const c of node.namedChildren) {
        if (c.equals(mod)) continue;
        if (c.type === "dotted_name")
          ctx.imports.push({
            local: c.text,
            imported: c.text,
            module: mod.text,
            line,
          });
        else if (c.type === "aliased_import") {
          const nm = field(c, "name")?.text;
          const alias = field(c, "alias")?.text;
          if (nm)
            ctx.imports.push({
              local: alias ?? nm,
              imported: nm,
              module: mod.text,
              line,
            });
        } else if (c.type === "wildcard_import")
          ctx.imports.push({
            local: "*",
            imported: "*",
            module: mod.text,
            line,
          });
      }
    } else if (node.type === "import_statement") {
      for (const c of node.namedChildren) {
        if (c.type === "dotted_name")
          ctx.imports.push({
            local: c.text.split(".")[0],
            imported: "*",
            module: c.text,
            line,
          });
        else if (c.type === "aliased_import") {
          const nm = field(c, "name")?.text;
          const alias = field(c, "alias")?.text;
          if (nm && alias)
            ctx.imports.push({ local: alias, imported: "*", module: nm, line });
        }
      }
    }
  }
}

// ---------- Go ----------

function firstDescendant(n: Node, type: string, depth = 4): Node | null {
  if (n.type === type) return n;
  if (depth === 0) return null;
  for (const c of n.namedChildren) {
    const r = firstDescendant(c, type, depth - 1);
    if (r) return r;
  }
  return null;
}

function goSymbols(ctx: Ctx, root: Node): SymbolNode[] {
  const out: SymbolNode[] = [];
  const methods: { node: SymbolNode; recv: string }[] = [];
  const isExported = (name: string) => /^[A-Z]/.test(name);
  for (const d of root.namedChildren) {
    switch (d.type) {
      case "type_declaration": {
        const specs = d.namedChildren.filter(
          (c) => c.type === "type_spec" || c.type === "type_alias",
        );
        for (const s of specs) {
          const nameNode = field(s, "name");
          if (!nameNode) continue;
          const t = field(s, "type");
          const kind: SymbolKindName =
            t?.type === "struct_type"
              ? "struct"
              : t?.type === "interface_type"
                ? "interface"
                : "type";
          const whole = specs.length === 1;
          const n = make(ctx, s, nameNode.text, kind, {
            outerStart: whole ? d : s,
            outerEnd: whole ? d : s,
            nameNode,
            exported: isExported(nameNode.text),
            signatureUntil: kind === "type" ? null : t,
          });
          if (t && kind === "struct") {
            for (const fd of t.descendantsOfType("field_declaration")) {
              for (const fn of fd.namedChildren.filter(
                (c) => c.type === "field_identifier",
              )) {
                n.children.push(
                  make(ctx, fd, fn.text, "property", {
                    nameNode: fn,
                    exported: isExported(fn.text),
                  }),
                );
              }
            }
          } else if (t && kind === "interface") {
            for (const me of t.namedChildren) {
              if (me.type !== "method_spec" && me.type !== "method_elem")
                continue;
              const mn = field(me, "name");
              if (mn)
                n.children.push(
                  make(ctx, me, mn.text, "method", {
                    nameNode: mn,
                    signatureOnly: true,
                    exported: isExported(mn.text),
                  }),
                );
            }
          }
          out.push(n);
        }
        break;
      }
      case "function_declaration": {
        const nameNode = field(d, "name");
        if (nameNode)
          out.push(
            make(ctx, d, nameNode.text, "function", {
              nameNode,
              signatureUntil: field(d, "body"),
              exported: isExported(nameNode.text),
            }),
          );
        break;
      }
      case "method_declaration": {
        const nameNode = field(d, "name");
        const recvNode = field(d, "receiver");
        if (!nameNode) break;
        const recv =
          (recvNode && firstDescendant(recvNode, "type_identifier")?.text) ||
          "";
        const n = make(ctx, d, nameNode.text, "method", {
          nameNode,
          signatureUntil: field(d, "body"),
          exported: isExported(nameNode.text),
          detail: recv ? `receiver ${recv}` : undefined,
        });
        methods.push({ node: n, recv });
        break;
      }
      case "const_declaration":
      case "var_declaration": {
        const kind: SymbolKindName =
          d.type === "const_declaration" ? "constant" : "variable";
        const specs = d.descendantsOfType(
          d.type === "const_declaration" ? "const_spec" : "var_spec",
        );
        const whole = specs.length === 1;
        for (const s of specs) {
          // `var _ = Describe("…", func() { … })`: a call made for its effect, at package level
          for (const v of field(s, "value")?.namedChildren ?? []) {
            const walk = (b: Node, children: SymbolNode[]) => {
              for (const st of b.namedChildren)
                addCallbacks(ctx, st, children, walk);
            };
            if (field(s, "name")?.text === "_") addCallbacks(ctx, v, out, walk);
          }
          for (const nameNode of s.namedChildren.filter(
            (c) => c.type === "identifier",
          )) {
            // only the names before `=`/type: stop at the first non-identifier after names
            if (
              field(s, "value") &&
              nameNode.startIndex >= field(s, "value")!.startIndex
            )
              break;
            out.push(
              make(ctx, s, nameNode.text, kind, {
                outerStart: whole ? d : s,
                outerEnd: whole ? d : s,
                nameNode,
                exported: isExported(nameNode.text),
              }),
            );
          }
        }
        break;
      }
      case "import_declaration": {
        for (const spec of d.descendantsOfType("import_spec")) {
          const pathNode = field(spec, "path");
          if (!pathNode) continue;
          const module = stripQuotes(pathNode.text);
          const alias = field(spec, "name")?.text;
          ctx.imports.push({
            local: alias ?? module.split("/").pop() ?? module,
            imported: "*",
            module,
            line: spec.startPosition.row,
          });
        }
        break;
      }
      default:
        noteUnhandled(ctx, d);
        break;
    }
  }
  // methods belong to their receiver type when it is declared in this file
  for (const { node, recv } of methods) {
    const owner = out.find(
      (o) =>
        o.name === recv &&
        (o.kind === "struct" || o.kind === "interface" || o.kind === "type"),
    );
    if (owner) owner.children.push(node);
    else {
      if (recv) node.name = `${recv}.${node.name}`;
      out.push(node);
    }
  }
  return out;
}

// ---------- Rust ----------

const RUST_ATTR = new Set(["attribute_item", "inner_attribute_item"]);

function rustItems(
  ctx: Ctx,
  parent: Node,
  out: SymbolNode[],
  inTraitOrImpl: boolean,
): void {
  for (const { node: d, first } of withLeading(parent, RUST_ATTR)) {
    const nameNode = field(d, "name");
    const exported = d.children.some((c) => c.type === "visibility_modifier");
    const o = (extra: MakeOpts = {}): MakeOpts => ({
      outerStart: first,
      outerEnd: d,
      nameNode,
      exported,
      ...extra,
    });
    switch (d.type) {
      case "struct_item":
      case "union_item": {
        if (!nameNode) break;
        const n = make(
          ctx,
          d,
          nameNode.text,
          "struct",
          o({ signatureUntil: field(d, "body") }),
        );
        const body = field(d, "body");
        if (body) {
          for (const fd of body.namedChildren.filter(
            (c) => c.type === "field_declaration",
          )) {
            const fn = field(fd, "name");
            if (fn)
              n.children.push(
                make(ctx, fd, fn.text, "property", {
                  nameNode: fn,
                  exported: fd.children.some(
                    (c) => c.type === "visibility_modifier",
                  ),
                }),
              );
          }
        }
        out.push(n);
        break;
      }
      case "enum_item": {
        if (!nameNode) break;
        const n = make(
          ctx,
          d,
          nameNode.text,
          "enum",
          o({ signatureUntil: field(d, "body") }),
        );
        const body = field(d, "body");
        if (body) {
          for (const v of body.namedChildren.filter(
            (c) => c.type === "enum_variant",
          )) {
            const vn = field(v, "name");
            if (vn)
              n.children.push(
                make(ctx, v, vn.text, "enumMember", { nameNode: vn }),
              );
          }
        }
        out.push(n);
        break;
      }
      case "trait_item": {
        if (!nameNode) break;
        const body = field(d, "body");
        const n = make(
          ctx,
          d,
          nameNode.text,
          "trait",
          o({ signatureUntil: body }),
        );
        if (body) rustItems(ctx, body, n.children, true);
        out.push(n);
        break;
      }
      case "impl_item": {
        const type = field(d, "type");
        if (!type) break;
        const trait = field(d, "trait");
        const base = type.text.replace(/<[\s\S]*$/, "").trim();
        const body = field(d, "body");
        const n = make(
          ctx,
          d,
          trait ? `impl ${trait.text} for ${type.text}` : `impl ${type.text}`,
          "impl",
          {
            outerStart: first,
            outerEnd: d,
            signatureUntil: body,
            scopeName: base,
          },
        );
        if (body) rustItems(ctx, body, n.children, true);
        out.push(n);
        break;
      }
      case "function_item":
      case "function_signature_item": {
        if (!nameNode) break;
        out.push(
          make(
            ctx,
            d,
            nameNode.text,
            inTraitOrImpl ? "method" : "function",
            o({
              signatureUntil: field(d, "body"),
              signatureOnly: d.type === "function_signature_item",
            }),
          ),
        );
        break;
      }
      case "mod_item": {
        if (!nameNode) break;
        const body = field(d, "body");
        const n = make(
          ctx,
          d,
          nameNode.text,
          "module",
          o({ signatureUntil: body }),
        );
        if (body) rustItems(ctx, body, n.children, false);
        out.push(n);
        break;
      }
      case "const_item":
      case "static_item":
        if (nameNode)
          out.push(
            make(
              ctx,
              d,
              nameNode.text,
              "constant",
              o({ signatureUntil: field(d, "value") }),
            ),
          );
        break;
      case "type_item":
        if (nameNode) out.push(make(ctx, d, nameNode.text, "type", o()));
        break;
      case "macro_definition":
        if (nameNode)
          out.push(
            make(ctx, d, nameNode.text, "function", o({ detail: "macro" })),
          );
        break;
      case "use_declaration":
        ctx.imports.push(...rustUse(d));
        break;
      default:
        noteUnhandled(ctx, d);
        break;
    }
  }
}

function rustUse(d: Node): ImportBinding[] {
  const arg = field(d, "argument");
  if (!arg) return [];
  const line = d.startPosition.row;
  const text = arg.text.replace(/\s+/g, "");
  // `a::b::C`, `a::b::{C, D as E}`, `a::*`
  const group = /^(.*)::\{(.*)\}$/.exec(text);
  if (group) {
    return group[2]
      .split(",")
      .filter(Boolean)
      .map((p) => {
        const [nm, alias] = p.split(/as/);
        return { local: alias || nm, imported: nm, module: group[1], line };
      });
  }
  const last = text.split("::").pop() ?? text;
  const mod = text.slice(0, Math.max(0, text.length - last.length - 2));
  return [{ local: last, imported: last, module: mod, line }];
}

// ---------- Java ----------

const JAVA_TYPE_KINDS: Record<string, SymbolKindName> = {
  class_declaration: "class",
  interface_declaration: "interface",
  enum_declaration: "enum",
  record_declaration: "class",
  annotation_type_declaration: "interface",
};

function javaDeclarations(ctx: Ctx, parent: Node, out: SymbolNode[]): void {
  for (const d of parent.namedChildren) {
    const nameNode = field(d, "name");
    const kind = JAVA_TYPE_KINDS[d.type];
    const exported = !!d.namedChildren.find(
      (c) => c.type === "modifiers" && /\bpublic\b/.test(c.text),
    );
    if (kind && nameNode) {
      const body = field(d, "body");
      const n = make(ctx, d, nameNode.text, kind, {
        nameNode,
        signatureUntil: body,
        exported,
      });
      if (body) {
        if (d.type === "enum_declaration") {
          for (const c of body.namedChildren) {
            if (c.type === "enum_constant") {
              const cn = field(c, "name");
              if (cn)
                n.children.push(
                  make(ctx, c, cn.text, "enumMember", { nameNode: cn }),
                );
            } else if (c.type === "enum_body_declarations")
              javaDeclarations(ctx, c, n.children);
          }
        } else javaDeclarations(ctx, body, n.children);
      }
      out.push(n);
      continue;
    }
    switch (d.type) {
      case "method_declaration":
        if (nameNode)
          out.push(
            make(ctx, d, nameNode.text, "method", {
              nameNode,
              signatureUntil: field(d, "body"),
              signatureOnly: !field(d, "body"),
              exported,
            }),
          );
        break;
      case "constructor_declaration":
      case "compact_constructor_declaration":
        if (nameNode)
          out.push(
            make(ctx, d, nameNode.text, "constructor", {
              nameNode,
              signatureUntil: field(d, "body"),
              exported,
            }),
          );
        break;
      case "field_declaration":
      case "constant_declaration":
        for (const v of d.namedChildren.filter(
          (c) => c.type === "variable_declarator",
        )) {
          const vn = field(v, "name");
          if (vn)
            out.push(
              make(ctx, d, vn.text, "property", {
                nameNode: vn,
                exported,
                signatureUntil: field(v, "value"),
              }),
            );
        }
        break;
      case "import_declaration": {
        const id = d.namedChildren.find(
          (c) => c.type === "scoped_identifier" || c.type === "identifier",
        );
        if (id && !d.children.some((c) => c.type === "asterisk")) {
          const parts = id.text.split(".");
          ctx.imports.push({
            local: parts[parts.length - 1],
            imported: parts[parts.length - 1],
            module: parts.slice(0, -1).join("."),
            line: d.startPosition.row,
          });
        }
        break;
      }
      default:
        noteUnhandled(ctx, d);
        break;
    }
  }
}

// ---------- other grammars: generic declaration table ----------

const GENERIC_KINDS: Record<string, SymbolKindName> = {
  class_declaration: "class",
  class_definition: "class",
  class_specifier: "class",
  class: "class",
  interface_declaration: "interface",
  struct_specifier: "struct",
  struct_declaration: "struct",
  enum_declaration: "enum",
  enum_specifier: "enum",
  trait_declaration: "trait",
  namespace_definition: "namespace",
  namespace_declaration: "namespace",
  module: "module",
  function_definition: "function",
  function_declaration: "function",
  function_definition_statement: "function", // Lua
  local_function_definition_statement: "function",
  method_declaration: "method",
  method_definition: "method",
  method: "method",
  singleton_method: "method",
  constructor_declaration: "constructor",
};
const GENERIC_CONTAINERS = new Set<SymbolKindName>([
  "class",
  "interface",
  "struct",
  "enum",
  "trait",
  "namespace",
  "module",
]);
const GENERIC_WALK =
  /(^program$|^source_file$|^translation_unit$|body$|_list$|^namespace|^export|^linkage_specification$|^template_declaration$|^declaration_list$)/;

function genericName(n: Node): Node | null {
  const direct = field(n, "name");
  if (direct) return direct;
  let d = field(n, "declarator");
  for (let i = 0; d && i < 6; i++) {
    if (/identifier|destructor_name|operator_name/.test(d.type)) return d;
    d = field(d, "declarator") ?? field(d, "name");
  }
  return null;
}

function genericWalk(
  ctx: Ctx,
  parent: Node,
  out: SymbolNode[],
  depth: number,
): void {
  if (depth > 8) return;
  for (const c of parent.namedChildren) {
    const kind = GENERIC_KINDS[c.type];
    const nameNode = kind ? genericName(c) : null;
    if (kind && nameNode) {
      const body = field(c, "body");
      const n = make(ctx, c, nameNode.text, kind, {
        nameNode,
        signatureUntil: body,
      });
      if (GENERIC_CONTAINERS.has(kind))
        genericWalk(ctx, c, n.children, depth + 1);
      out.push(n);
    } else if (GENERIC_WALK.test(c.type)) {
      genericWalk(ctx, c, out, depth + 1);
    } else {
      addCallbacks(ctx, c, out, (b, children) =>
        genericWalk(ctx, b, children, depth + 1),
      );
    }
  }
}

// ---------- entry point ----------

function sortTree(nodes: SymbolNode[]): void {
  nodes.sort(
    (a, b) =>
      a.range.startLine - b.range.startLine ||
      a.range.startColumn - b.range.startColumn,
  );
  for (const n of nodes) sortTree(n.children);
}

function parseProblems(root: Node): string[] {
  const out: string[] = [];
  const walk = (n: Node) => {
    if (out.length >= MAX_PARSE_DIAGNOSTICS) return;
    if (n.type === "ERROR" || n.isMissing()) {
      out.push(
        `syntax error near line ${n.startPosition.row + 1}${n.isMissing() ? ` (missing ${n.type})` : ""}`,
      );
      return;
    }
    for (const c of n.children) if (c.hasError()) walk(c);
  };
  walk(root);
  return out;
}

export type AstOutcome =
  | { ok: true; index: SymbolIndex }
  | {
      ok: false;
      reason: string;
      /** The file type is supported, extraction itself failed. */
      failed?: boolean;
    };

export function astSupports(uri: string): boolean {
  return getFullLanguageName(uri) !== undefined;
}

export async function extractWithTreeSitter(
  uri: string,
  content: string,
): Promise<AstOutcome> {
  const language = getFullLanguageName(uri);
  if (!language)
    return {
      ok: false,
      reason: "no tree-sitter grammar is bundled for this file type",
    };
  if (content.length > MAX_CHARS) {
    return {
      ok: false,
      reason: `file is too large to index (${content.length} characters, limit ${MAX_CHARS})`,
    };
  }
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const parser = await getParserForFile(uri);
  if (!parser)
    return {
      ok: false,
      failed: true,
      reason: `the ${language} grammar could not be loaded`,
    };

  let tree: Parser.Tree | undefined;
  try {
    tree = parser.parse(text);
    const root = tree.rootNode;
    const ctx: Ctx = {
      lines: text.split(/\r?\n/),
      language,
      imports: [],
      unhandled: [],
      callbackDepth: 0,
    };
    const roots: SymbolNode[] = [];
    let generic = false;

    switch (language) {
      case LanguageName.TYPESCRIPT:
      case LanguageName.TSX:
      case LanguageName.JAVASCRIPT:
        tsStatements(ctx, root, roots);
        tsImports(ctx, root);
        break;
      case LanguageName.PYTHON:
        pyStatements(ctx, root, roots, false);
        pyImports(ctx, root);
        break;
      case LanguageName.GO:
        roots.push(...goSymbols(ctx, root));
        break;
      case LanguageName.RUST:
        rustItems(ctx, root, roots, false);
        break;
      case LanguageName.JAVA:
        javaDeclarations(ctx, root, roots);
        break;
      default:
        generic = true;
        genericWalk(ctx, root, roots, 0);
    }

    const diagnostics: string[] = [];
    let status: SymbolIndex["status"] = "complete";
    const hasSyntaxErrors = root.hasError();
    if (hasSyntaxErrors) {
      status = "partial";
      diagnostics.push(...parseProblems(root));
      diagnostics.push(
        "the file does not parse cleanly; declarations near the errors may be missing or cut short",
      );
    }
    if (ctx.unhandled.length > 0) {
      status = "partial";
      const seen = new Map<string, number>();
      for (const u of ctx.unhandled)
        if (!seen.has(u.type)) seen.set(u.type, u.line);
      diagnostics.push(
        `declaration kinds this extractor does not model: ${[...seen]
          .slice(0, 4)
          .map(([t, l]) => `${t} (line ${l})`)
          .join(", ")}`,
      );
    }
    if (generic) {
      status = "partial";
      diagnostics.push(
        `generic extraction for ${language}: top-level and nested type/function declarations only; members of other kinds may be missing`,
      );
    }
    // tree-sitter counts rows by "\n"; an editor also breaks lines at a bare "\r"
    if (/\r(?!\n)/.test(text)) {
      status = "partial";
      diagnostics.push(
        "the file contains bare CR line breaks; line numbers may differ from the editor's",
      );
    }

    sortTree(roots);
    const index = emptyIndex(
      uri,
      language,
      ctx.lines.length,
      status,
      diagnostics,
    );
    index.source = "ast";
    index.roots = roots;
    index.all = finalizeTree(roots);
    index.imports = ctx.imports;
    index.hasSyntaxErrors = hasSyntaxErrors;
    index.modelled = !generic;
    return { ok: true, index };
  } catch (e) {
    return {
      ok: false,
      failed: true,
      reason: `parser failed: ${e instanceof Error ? e.message : String(e)}`,
    };
  } finally {
    // wasm memory is not garbage collected
    try {
      tree?.delete();
    } catch {
      /* already freed */
    }
    try {
      parser.delete();
    } catch {
      /* already freed */
    }
  }
}
