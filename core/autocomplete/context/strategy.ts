/**
 * Cheap, deterministic classification of what is being typed, from the text around the cursor
 * only (no model, no parsing). The result narrows which context is worth gathering:
 *
 *   member    `this.userService.|`      -> the declared type of the receiver
 *   argument  `save(|` / `new Foo(|`    -> the callee's receiver type / the constructed class
 *   type      `name: |`, `as |`, ...    -> imported types
 *   import    `import { | } from`       -> nothing from the imports/root path (not needed, slow)
 *   block     start of a statement      -> default pipeline
 *   inline    code after the cursor     -> default pipeline
 *
 * When the line does not clearly match one of these, `undefined` is returned and the generic
 * pipeline runs unchanged.
 */
export type StrategyKind =
  "member" | "argument" | "type" | "import" | "block" | "inline";

export interface CompletionStrategy {
  kind: StrategyKind;
  /** Names whose definitions are likely needed (declared types, constructed classes). */
  symbols: string[];
  /** type position: prefer imported types, ranked by this typed prefix. */
  typePrefix?: string;
}

const IDENT = "[A-Za-z_$][\\w$]*";
const NOT_TYPES = new Set([
  "Promise",
  "Array",
  "Map",
  "Set",
  "Record",
  "Partial",
  "Required",
  "Readonly",
  "Omit",
  "Pick",
  "String",
  "Number",
  "Boolean",
  "Date",
  "Object",
  "Function",
  "Error",
  "Buffer",
  "Uint8Array",
  "ReadonlyArray",
  "WeakMap",
  "WeakSet",
  "Awaited",
  "Exclude",
  "Extract",
  "Observable",
]);
const NOT_CALLEES = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "function",
  "return",
  "await",
  "typeof",
  "new",
  "async",
]);
const MAX_SCAN_CHARS = 200_000;

const IMPORT_LINE =
  /^\s*(?:import\b|export\b[^=(]*\bfrom\b|(?:const|let|var)\s+[^=]*=\s*require\()/;
// `name: |`, `name?: |`, `): |` in a declaration, `as |`, `extends |`, `implements |`
const TYPE_POSITION =
  /^\s*(?:(?:export|public|private|protected|readonly|static|declare|abstract)\s+)*(?:const\s+|let\s+|var\s+)?[\w$]+\??:\s*([\w$.]*)$|\bas\s+([\w$.]*)$|\b(?:extends|implements)\s+(?:[\w$.<>]+\s*,\s*)*([\w$.]*)$|\)\s*:\s*([\w$.]*)$/;
const CLOSERS_ONLY = /^[\s)\]}>;,]*$/;

function isTypeScript(filepath: string): boolean {
  return /\.(?:ts|tsx|mts|cts)$/.test(filepath);
}

/** Index of the `(` that is still open at the end of `line`, or -1. */
function openParen(line: string): number {
  let depth = 0;
  for (let i = line.length - 1; i >= 0; i--) {
    const c = line[i];
    if (c === ")" || c === "]" || c === "}") depth++;
    else if (c === "[" || c === "{") {
      if (depth === 0) return -1; // inside an array/object literal: not a plain argument list
      depth--;
    } else if (c === "(") {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

/**
 * Declared type names of `name` in `text`: `private readonly userService: UserService`,
 * `repo: Repository<User>`, `const svc = new UserService(`. Falls back to the usual naming
 * convention (`userService` -> `UserService`) when no declaration is found.
 */
export function declaredTypes(text: string, name: string): string[] {
  const types: string[] = [];
  const scan =
    text.length > MAX_SCAN_CHARS ? text.slice(0, MAX_SCAN_CHARS) : text;
  const escaped = name.replace(/\$/g, "\\$");
  const typed = new RegExp(
    `(?<![\\w$.])${escaped}\\s*[?!]?\\s*:\\s*([A-Z][\\w$]*)(?:<([^>\\n]*)>)?`,
  );
  const constructed = new RegExp(
    `(?<![\\w$.])${escaped}\\s*=\\s*new\\s+([A-Z][\\w$]*)`,
  );
  const m = typed.exec(scan) ?? constructed.exec(scan);
  if (m) {
    types.push(m[1]);
    if (m[2]) {
      for (const g of m[2].match(/[A-Z][\w$]*/g) ?? []) types.push(g);
    }
  } else if (/^[a-z]/.test(name)) {
    types.push(name[0].toUpperCase() + name.slice(1));
  }
  return [...new Set(types)].filter((t) => !NOT_TYPES.has(t)).slice(0, 3);
}

export function detectStrategy(
  filepath: string,
  linePrefix: string,
  lineSuffix: string,
  fileText: string,
): CompletionStrategy | undefined {
  if (IMPORT_LINE.test(linePrefix)) {
    return { kind: "import", symbols: [] };
  }

  // member access: `a.b.|` or `a.b.par|`
  const member = new RegExp(
    `(${IDENT}(?:\\??\\.${IDENT})*)\\??\\.(${IDENT})?$`,
  ).exec(linePrefix);
  if (
    member &&
    !/^\s*(?:\/\/|\*|#)/.test(linePrefix) &&
    !/\d\.$/.test(linePrefix)
  ) {
    const receiver = member[1].split(/\??\./).pop() as string;
    if (receiver !== "this" && receiver !== "super") {
      return { kind: "member", symbols: declaredTypes(fileText, receiver) };
    }
    return { kind: "member", symbols: [] };
  }

  // argument list: `callee(|` / `new Foo(a, |`
  const paren = openParen(linePrefix);
  if (paren > 0) {
    const callee = new RegExp(
      `(new\\s+)?((?:${IDENT}\\??\\.)*)(${IDENT})\\s*$`,
    ).exec(linePrefix.slice(0, paren));
    if (callee && !NOT_CALLEES.has(callee[3])) {
      const symbols: string[] = [];
      if (callee[1]) {
        symbols.push(callee[3]); // new Foo(  -> Foo's constructor
      } else if (callee[2]) {
        const receiver = callee[2]
          .replace(/\??\.$/, "")
          .split(/\??\./)
          .pop() as string;
        if (receiver !== "this" && receiver !== "super") {
          symbols.push(...declaredTypes(fileText, receiver)); // userService.save(
        }
      } else {
        symbols.push(callee[3]);
      }
      return { kind: "argument", symbols: symbols.slice(0, 3) };
    }
  }

  if (isTypeScript(filepath)) {
    const t = TYPE_POSITION.exec(linePrefix);
    if (t) {
      const typed = (t[1] ?? t[2] ?? t[3] ?? t[4] ?? "")
        .split(".")
        .pop() as string;
      return { kind: "type", symbols: [], typePrefix: typed };
    }
  }

  if (lineSuffix.trim() !== "" && !CLOSERS_ONLY.test(lineSuffix)) {
    return { kind: "inline", symbols: [] };
  }
  const t = linePrefix.trim();
  if (t === "" || t.endsWith("{") || t.endsWith("=>")) {
    return { kind: "block", symbols: [] };
  }
  return undefined;
}
