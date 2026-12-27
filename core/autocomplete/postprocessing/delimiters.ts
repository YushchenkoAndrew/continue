/**
 * A small lexer that finds the brackets that are really brackets: the ones outside strings,
 * character literals, comments and regular expressions. It is not a parser. It has to work on
 * half-written code (a prompt window that starts mid-file, a completion that stops mid-line), so
 * it never fails: an unterminated ordinary string ends at its line.
 */

export interface LexRules {
  lineComments: string[];
  blockComment?: [string, string];
  /** Quote characters that open an ordinary, single-line string. */
  quotes: string[];
  /** `"""` / `'''` strings that span lines. */
  tripleQuotes: boolean;
  /** Backtick strings that span lines; with `interpolate`, `${ }` holds code (JS/TS). */
  backtick?: { interpolate: boolean };
  /** `'x'` is a character literal, any other `'` is a lifetime or label (Rust). */
  charLiteralOnly?: boolean;
  /** `1'000'000` (C++, C). */
  digitSeparator?: boolean;
  /** `/.../` literals (JS/TS). */
  regexLiterals?: boolean;
  /** `@"..."` with `""` as the escape (C#). */
  verbatimStrings?: boolean;
  /** `#` starts a comment only at a line start or after a space (shell, YAML). */
  spacedHash?: boolean;
}

const C_LIKE: LexRules = {
  lineComments: ["//"],
  blockComment: ["/*", "*/"],
  quotes: ['"', "'"],
  tripleQuotes: false,
};

const HASH: LexRules = {
  lineComments: ["#"],
  quotes: ['"', "'"],
  tripleQuotes: false,
};

const PLAIN: LexRules = {
  lineComments: [],
  quotes: ['"'],
  tripleQuotes: false,
};

const JS: LexRules = {
  ...C_LIKE,
  backtick: { interpolate: true },
  regexLiterals: true,
};

const BY_EXTENSION: Record<string, LexRules> = {
  ts: JS,
  tsx: JS,
  js: JS,
  jsx: JS,
  mjs: JS,
  cjs: JS,
  mts: JS,
  cts: JS,
  vue: JS,
  svelte: JS,
  c: { ...C_LIKE, digitSeparator: true },
  h: { ...C_LIKE, digitSeparator: true },
  cpp: { ...C_LIKE, digitSeparator: true },
  cc: { ...C_LIKE, digitSeparator: true },
  cxx: { ...C_LIKE, digitSeparator: true },
  hpp: { ...C_LIKE, digitSeparator: true },
  cs: { ...C_LIKE, tripleQuotes: true, verbatimStrings: true },
  java: { ...C_LIKE, tripleQuotes: true },
  kt: { ...C_LIKE, tripleQuotes: true },
  scala: { ...C_LIKE, tripleQuotes: true, charLiteralOnly: true },
  swift: { ...C_LIKE, tripleQuotes: true, quotes: ['"'] },
  dart: { ...C_LIKE, tripleQuotes: true },
  go: { ...C_LIKE, backtick: { interpolate: false } },
  rs: { ...C_LIKE, charLiteralOnly: true },
  php: { ...C_LIKE, lineComments: ["//", "#"] },
  css: { ...C_LIKE, lineComments: [] },
  scss: C_LIKE,
  less: C_LIKE,
  json: { ...C_LIKE, quotes: ['"'] },
  jsonc: { ...C_LIKE, quotes: ['"'] },
  py: { ...HASH, tripleQuotes: true },
  rb: HASH,
  sh: { ...HASH, spacedHash: true },
  bash: { ...HASH, spacedHash: true },
  yaml: { ...HASH, spacedHash: true },
  yml: { ...HASH, spacedHash: true },
  toml: { ...HASH, tripleQuotes: true },
  nix: { ...HASH, blockComment: ["/*", "*/"], quotes: ['"'] },
  sql: { ...C_LIKE, lineComments: ["--"] },
  lua: { ...HASH, lineComments: ["--"] },
};

/** Rules for a file, by extension. Unknown types only treat `"..."` as a string. */
export function lexRulesFor(filepath: string | undefined): LexRules {
  if (!filepath) return C_LIKE;
  const name = filepath.split(/[/\\]/).pop() ?? "";
  const extension = name.includes(".")
    ? name.slice(name.lastIndexOf(".") + 1).toLowerCase()
    : "";
  return BY_EXTENSION[extension] ?? PLAIN;
}

export interface Bracket {
  char: string;
  offset: number;
}

const OPENERS = "([{";
export const PAIRS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

/** What may come before a `/` that starts a regular expression. */
const BEFORE_REGEX = "(,=:[!&|?{};+-*%<>~^";
const WORD_BEFORE_REGEX =
  /\b(return|typeof|case|in|of|delete|void|throw|yield|await)$/;

/** Every bracket of `text` that is code. */
export function scanBrackets(text: string, rules: LexRules): Bracket[] {
  const out: Bracket[] = [];
  // brace depth of each `${` of a template literal we are inside
  const templates: number[] = [];
  let i = 0;
  const n = text.length;
  let lastSignificant = "";

  const lineEnd = (from: number) => {
    const at = text.indexOf("\n", from);
    return at === -1 ? n : at;
  };

  /** Skips a quoted string; an ordinary one ends at its line. */
  const skipQuoted = (from: number, quote: string): number => {
    let k = from + 1;
    while (k < n) {
      const c = text[k];
      if (c === "\\") {
        k += 2;
        continue;
      }
      if (c === quote) return k + 1;
      if (c === "\n") return k;
      k++;
    }
    return n;
  };

  /** Returns the position after the backtick, or after `${` (which is pushed). */
  const skipTemplate = (from: number): number => {
    let k = from;
    while (k < n) {
      const c = text[k];
      if (c === "\\" && rules.backtick!.interpolate) {
        k += 2;
        continue;
      }
      if (c === "`") return k + 1;
      if (rules.backtick!.interpolate && c === "$" && text[k + 1] === "{") {
        templates.push(0);
        return k + 2;
      }
      k++;
    }
    return n;
  };

  while (i < n) {
    const c = text[i];

    const comment = rules.lineComments.find((m) => text.startsWith(m, i));
    if (
      comment &&
      !(comment === "#" && rules.spacedHash && i > 0 && !/\s/.test(text[i - 1]))
    ) {
      i = lineEnd(i);
      continue;
    }
    if (rules.blockComment && text.startsWith(rules.blockComment[0], i)) {
      const end = text.indexOf(
        rules.blockComment[1],
        i + rules.blockComment[0].length,
      );
      i = end === -1 ? n : end + rules.blockComment[1].length;
      continue;
    }
    if (
      rules.tripleQuotes &&
      (text.startsWith('"""', i) || text.startsWith("'''", i))
    ) {
      const mark = text.slice(i, i + 3);
      const end = text.indexOf(mark, i + 3);
      i = end === -1 ? n : end + 3;
      lastSignificant = '"';
      continue;
    }
    if (rules.verbatimStrings && c === "@" && text[i + 1] === '"') {
      let k = i + 2;
      while (k < n) {
        if (text[k] === '"') {
          if (text[k + 1] === '"') {
            k += 2;
            continue;
          }
          break;
        }
        k++;
      }
      i = k + 1;
      lastSignificant = '"';
      continue;
    }
    if (rules.backtick && c === "`") {
      i = skipTemplate(i + 1);
      lastSignificant = "`";
      continue;
    }
    if (c === "'" && rules.charLiteralOnly) {
      // 'x', '\n', '\u{1F600}' are literals; 'a in `<'a>` is a lifetime
      const literal = /^'(\\[^'\n]{1,10}|[^\\'\n])'/.exec(
        text.slice(i, i + 14),
      );
      i += literal ? literal[0].length : 1;
      lastSignificant = "'";
      continue;
    }
    if (rules.quotes.includes(c)) {
      if (
        c === "'" &&
        rules.digitSeparator &&
        /[0-9a-fA-F]/.test(text[i - 1] ?? "") &&
        /[0-9a-fA-F]/.test(text[i + 1] ?? "")
      ) {
        i++;
        continue;
      }
      i = skipQuoted(i, c);
      lastSignificant = c;
      continue;
    }
    if (
      rules.regexLiterals &&
      c === "/" &&
      (lastSignificant === "" ||
        BEFORE_REGEX.includes(lastSignificant) ||
        WORD_BEFORE_REGEX.test(text.slice(Math.max(0, i - 10), i).trimEnd()))
    ) {
      let k = i + 1;
      let inClass = false;
      const stop = lineEnd(i);
      while (k < stop) {
        if (text[k] === "\\") {
          k += 2;
          continue;
        }
        if (text[k] === "[") inClass = true;
        else if (text[k] === "]") inClass = false;
        else if (text[k] === "/" && !inClass) break;
        k++;
      }
      if (k < stop) {
        i = k + 1;
        lastSignificant = "/";
        continue;
      }
    }

    if (templates.length > 0) {
      if (c === "{") templates[templates.length - 1]++;
      else if (c === "}") {
        if (templates[templates.length - 1] === 0) {
          templates.pop();
          i = skipTemplate(i + 1);
          continue;
        }
        templates[templates.length - 1]--;
      }
    }
    if (OPENERS.includes(c) || c in PAIRS) out.push({ char: c, offset: i });
    if (!/\s/.test(c)) lastSignificant = c;
    i++;
  }
  return out;
}

export interface Matching {
  /** closer offset -> the offset of the opener it closes. */
  openerOf: Map<number, number>;
  /** Closers whose type does not match the innermost open bracket. */
  mismatched: Set<number>;
}

/** Pairs brackets with a stack. A closer with no opener at all is simply not in `openerOf`. */
export function matchBrackets(brackets: Bracket[]): Matching {
  const stack: Bracket[] = [];
  const openerOf = new Map<number, number>();
  const mismatched = new Set<number>();
  for (const b of brackets) {
    if (!(b.char in PAIRS)) {
      stack.push(b);
      continue;
    }
    const top = stack[stack.length - 1];
    if (!top) continue;
    if (top.char !== PAIRS[b.char]) {
      mismatched.add(b.offset);
      continue;
    }
    stack.pop();
    openerOf.set(b.offset, top.offset);
  }
  return { openerOf, mismatched };
}
