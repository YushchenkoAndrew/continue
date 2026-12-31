/**
 * What is remembered of a source file to find it again: which words are in it and what it declares.
 * Read once with its imports, by patterns, for thousands of files; no text is kept, and words only
 * as hashes. Exact ranges and signatures come from the symbol index, for the few files that are shown.
 */

export interface Declaration {
  name: string;
  /** 1-based */
  line: number;
  exported: boolean;
}

export interface FileFacts {
  /** Hash of a word in the upper 28 bits, how often (1 to 15) in the lower 4; sorted. */
  words: Uint32Array;
  /** Words altogether, for how much one of them says. */
  size: number;
  declared: Declaration[];
  /** The file says that it is generated, or that it is not to be used any more. */
  mark?: "generated" | "deprecated";
}

const MAX_CHARS = 400_000;
const MAX_WORDS = 2500;
const MAX_DECLARED = 80;

const COMMON = new Set(
  "the and for with that this from are was not but have has had can all any its which when where what who how there here they them then than into out our your you will would should could about also only other some such each more most same very just like get set let var const new return if else import export function class public private static void string number boolean true false null undefined type interface async await in is of to on at by as an or be do it if no so we up us me my he go am src".split(
    " ",
  ),
);

/** `approvals`, `approved` and `approving` are one word when something is looked for. */
export function stem(w: string): string {
  if (w.length < 4) return w;
  let s = w;
  if (s.endsWith("ies") && s.length > 4) s = `${s.slice(0, -3)}y`;
  else if (/(?:ss|sh|ch|x)es$/.test(s)) s = s.slice(0, -2);
  else if (/[^su]s$/.test(s)) s = s.slice(0, -1);
  const cut = /(?:ing|ed|er|or|ion|al|ly|ment)$/.exec(s);
  if (cut && s.length - cut[0].length >= 4) {
    s = s.slice(0, -cut[0].length);
    // stopped, running
    if (/([bdgklmnprt])\1$/.test(s)) s = s.slice(0, -1);
  }
  return s.length > 4 && s.endsWith("e") ? s.slice(0, -1) : s;
}

/** The words of a name or a sentence, in one form: `getOrderDetails` is order, detail. */
export function wordsIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .matchAll(/[A-Za-z][A-Za-z0-9]*|\p{L}{3,}/gu)) {
    const w = m[0].toLowerCase();
    if (w.length < 2 || w.length > 40 || COMMON.has(w)) continue;
    out.push(stem(w));
  }
  return out;
}

export function hashWord(w: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < w.length; i++)
    h = Math.imul(h ^ w.charCodeAt(i), 0x01000193);
  return (h & 0xfffffff0) >>> 0;
}

/** How often a word is in the file, up to 15. */
export function countOf(words: Uint32Array, hash: number): number {
  let lo = 0;
  let hi = words.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const at = (words[mid] & 0xfffffff0) >>> 0;
    if (at === hash) return words[mid] & 15;
    if (at < hash) lo = mid + 1;
    else hi = mid - 1;
  }
  return 0;
}

const DECLARED: [RegExp, RegExp][] = [
  [
    /\.(?:[cm]?[jt]sx?|vue|svelte)$/,
    /^(export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:class|interface|function\*?|enum|type|namespace)\s+([A-Za-z_$][\w$]*)|^(export\s+)(?:const|let|var)\s+([A-Za-z_$][\w$]*)/,
  ],
  [/\.py$/, /^()(?:async\s+)?(?:class|def)\s+(\w+)/],
  [
    /\.go$/,
    /^(?=.*\b[A-Z])?()(?:func\s+(?:\([^)]*\)\s*)?|type\s+)([A-Za-z_]\w*)/,
  ],
  [
    /\.rs$/,
    /^\s*(pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|type|mod)\s+(\w+)/,
  ],
  [
    /\.(?:java|kt|cs|scala|swift|dart|php)$/,
    /^\s*(public\s+|export\s+|open\s+)?(?:(?:abstract|final|sealed|static|data|internal|private|protected|partial)\s+)*(?:class|interface|enum|struct|trait|object|protocol|record|func|fun|function|def)\s+(\w+)/,
  ],
  [/\.rb$/, /^\s*()(?:class|module|def)\s+(?:self\.)?([\w:]+)/],
  [
    /\.(?:c|h|cc|cpp|hpp)$/,
    /^()(?:class|struct|enum|namespace)\s+(\w+)|^()(?:[\w:*&<>]+\s+)+\*?(\w+)\s*\([^;]*$/,
  ],
];

export function factsFrom(content: string, path: string): FileFacts {
  const text =
    content.length > MAX_CHARS ? content.slice(0, MAX_CHARS) : content;
  const counts = new Map<number, number>();
  let size = 0;
  for (const w of wordsIn(text)) {
    size++;
    const h = hashWord(w);
    const n = counts.get(h);
    if (n !== undefined) counts.set(h, n + 1);
    else if (counts.size < MAX_WORDS) counts.set(h, 1);
  }
  const words = Uint32Array.from(
    [...counts].map(([h, n]) => (h | Math.min(15, n)) >>> 0),
  ).sort();

  const declared: Declaration[] = [];
  const pattern = DECLARED.find(([file]) => file.test(path))?.[1];
  if (pattern) {
    const named = new Set<string>();
    let line = 0;
    for (const l of text.split("\n")) {
      line++;
      if (l.length > 400) continue;
      const m = pattern.exec(l);
      const name = m?.[2] ?? m?.[4];
      if (!m || !name || named.has(name)) continue;
      named.add(name);
      declared.push({ name, line, exported: !!(m[1] || m[3]) });
      if (declared.length >= MAX_DECLARED) break;
    }
  }
  const head = text.slice(0, 600);
  const mark =
    /@generated|\b(?:auto-?)?generated\b.{0,60}\bdo not (?:edit|modify)|\bcode generated\b/i.test(
      head,
    )
      ? "generated"
      : /@deprecated|^\s*(?:\/\/|#|\/?\*+)\s*deprecated\b/im.test(head)
        ? "deprecated"
        : undefined;
  return { words, size, declared, ...(mark && { mark }) };
}

const spelled = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim()
    .toLowerCase();

/**
 * What is embedded for a chunk of code: where it is and what it declares, then its text. A piece from
 * the middle of a file does not say by itself what it belongs to. In the measurements (bench/) this
 * finds the right file among the first five more often, in total and on most of the projects.
 */
export function embeddedText(path: string, content: string): string {
  const names = [
    ...content.matchAll(
      /(?:class|interface|function|def|func|type|enum|struct)\s+(\w+)/g,
    ),
  ]
    .slice(0, 3)
    .map((m) => spelled(m[1]));
  // where the workspace lies on this machine says nothing
  const place = path.split("/").slice(-6).join("/");
  return `${[spelled(place), ...names].join(" ")}\n${content}`;
}
