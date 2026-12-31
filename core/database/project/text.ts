/** Reading source without running it: comments, brackets, lists and literals of many languages. */

export type Comments = "slash" | "hash" | "dash";

/** Comments become spaces, so that every place stays where it is. Strings are left as they are. */
export function withoutComments(text: string, style: Comments): string {
  const out = text.split("");
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (out[i] !== "\n") out[i] = " ";
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const two = text.slice(i, i + 2);
    const three = text.slice(i, i + 3);
    if (style === "hash" && (three === '"""' || three === "'''")) {
      const end = text.indexOf(three, i + 3);
      i = end < 0 ? text.length : end + 3;
    } else if (c === '"' || c === "'" || c === "`") {
      i = endOfString(text, i, style);
    } else if (
      (style === "slash" && two === "//") ||
      (style === "dash" && two === "--") ||
      (style === "hash" && c === "#")
    ) {
      const end = text.indexOf("\n", i);
      blank(i, end < 0 ? text.length : end);
      i = end < 0 ? text.length : end;
    } else if (style !== "hash" && two === "/*") {
      const end = text.indexOf("*/", i + 2);
      const to = end < 0 ? text.length : end + 2;
      blank(i, to);
      i = to;
    } else i++;
  }
  return out.join("");
}

/** The place behind the string that begins here. */
function endOfString(text: string, at: number, style: Comments): number {
  const q = text[at];
  for (let i = at + 1; i < text.length; i++) {
    const c = text[i];
    if (c === "\\" && style !== "dash") i++;
    else if (c === q) {
      if (style === "dash" && text[i + 1] === q) i++;
      else return i + 1;
    }
    // an apostrophe, or a string that nobody closed
    else if (c === "\n" && q !== "`" && style !== "dash") return i;
  }
  return text.length;
}

const PAIR: Record<string, string> = { "(": ")", "{": "}", "[": "]" };

/** The bracket that belongs to the one at `open`; -1 without one. */
export function closing(
  text: string,
  open: number,
  style: Comments = "slash",
): number {
  const stack: string[] = [];
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") {
      i = endOfString(text, i, style) - 1;
    } else if (PAIR[c]) stack.push(PAIR[c]);
    else if (c === ")" || c === "}" || c === "]") {
      if (stack.pop() !== c) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

export interface Piece {
  text: string;
  /** Place in the text it is from. */
  at: number;
}

/** What stands between brackets, divided at the commas (or another sign) of its own level. */
export function pieces(
  text: string,
  from = 0,
  to = text.length,
  sign = ",",
  style: Comments = "slash",
): Piece[] {
  const out: Piece[] = [];
  let begin = from;
  const push = (end: number) => {
    const raw = text.slice(begin, end);
    const lead = raw.length - raw.trimStart().length;
    if (raw.trim()) out.push({ text: raw.trim(), at: begin + lead });
  };
  for (let i = from; i < to; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`")
      i = endOfString(text, i, style) - 1;
    else if (PAIR[c]) {
      const end = closing(text, i, style);
      if (end < 0) break;
      i = end;
    } else if (c === sign) {
      push(i);
      begin = i + 1;
    }
  }
  push(to);
  return out;
}

export interface Call {
  name: string;
  /** Of the name. */
  at: number;
  open: number;
  close: number;
  args: Piece[];
}

/** The call whose bracket opens at `open`. */
export function callAt(
  text: string,
  name: string,
  at: number,
  open: number,
  style: Comments = "slash",
): Call | undefined {
  const close = closing(text, open, style);
  if (close < 0) return undefined;
  return {
    name,
    at,
    open,
    close,
    args: pieces(text, open + 1, close, ",", style),
  };
}

/** Calls whose name matches; the first group is the name. */
export function* calls(
  text: string,
  name: RegExp,
  style: Comments = "slash",
): Generator<Call & { match: RegExpExecArray }> {
  const re = new RegExp(`${name.source}\\s*(?:<[^()\\n]*>)?\\s*\\(`, "g");
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const c = callAt(text, m[1], m.index, re.lastIndex - 1, style);
    if (c) yield { ...c, match: m };
  }
}

/** `key: value` of an object, or `key = value` and `key => value` of an argument list. */
export function entriesOf(p: Piece | undefined): Map<string, Piece> {
  const out = new Map<string, Piece>();
  if (!p) return out;
  const t = p.text;
  const inner = /^[{[]/.test(t)
    ? pieces(t, 1, closing(t, 0) < 0 ? t.length : closing(t, 0))
    : pieces(t);
  for (const e of inner) {
    const m =
      /^(?:["'`]([^"'`]+)["'`]|\[?([\w$.]+)\]?)\s*(?::|=>|=(?!=))\s*/.exec(
        e.text,
      );
    if (m)
      out.set(m[1] ?? m[2], {
        text: e.text.slice(m[0].length),
        at: p.at + e.at + m[0].length,
      });
    else if (/^\w+$/.test(e.text))
      out.set(e.text, { text: e.text, at: p.at + e.at });
  }
  return out;
}

/** `name=value` among the arguments of a call. */
export function named(args: Piece[], key: string): string | undefined {
  for (const a of args) {
    const m = /^(\w+)\s*(?:=(?!=)|:)\s*/.exec(a.text);
    if (m?.[1] === key) return a.text.slice(m[0].length);
  }
  return undefined;
}

/** The value, if it is a text without anything put into it. */
export function literal(v: string | undefined): string | undefined {
  const m = /^[rubRUB]?(["'`])((?:\\.|(?!\1)[^\\])*)\1$/s.exec(v?.trim() ?? "");
  if (!m || (m[1] === "`" && m[2].includes("${"))) return undefined;
  return m[2].replace(/\\(["'`\\])/g, "$1");
}
export const isTrue = (v: string | undefined) =>
  /^true$/i.test(v?.trim() ?? "");
export const isFalse = (v: string | undefined) =>
  /^false$/i.test(v?.trim() ?? "");

export function lineOf(text: string, at: number): number {
  let n = 1;
  for (
    let i = text.indexOf("\n");
    i >= 0 && i < at;
    i = text.indexOf("\n", i + 1)
  )
    n++;
  return n;
}

export const snake = (s: string) =>
  s
    .replace(/([a-z\d])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
export const camel = (s: string) =>
  s
    .replace(/_+(\w)/g, (_, c: string) => c.toUpperCase())
    .replace(/^[A-Z]/, (c) => c.toLowerCase());

/** The English plural, as most libraries make it. */
export function plural(s: string): string {
  if (/person$/i.test(s)) return s.replace(/person$/i, "people");
  if (/child$/i.test(s)) return `${s}ren`;
  if (/(s|x|z|ch|sh)$/i.test(s)) return `${s}es`;
  if (/[^aeiou]y$/i.test(s)) return s.replace(/y$/i, "ies");
  return `${s}s`;
}
export function singular(s: string): string {
  if (/people$/i.test(s)) return s.replace(/people$/i, "person");
  if (/children$/i.test(s)) return s.replace(/ren$/i, "");
  if (/ies$/i.test(s)) return s.replace(/ies$/i, "y");
  if (/(ses|xes|zes|ches|shes)$/i.test(s)) return s.replace(/es$/i, "");
  if (/[^su]s$/i.test(s)) return s.slice(0, -1);
  return s;
}
