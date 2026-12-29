import { estimateTokens } from "./tokenEstimate";

/**
 * Results of a text search (ripgrep, `--heading -n -C 2`): parsed, ranked for the task, and shown
 * page by page. The complete result is kept outside the request; a page is a part of it, so
 * asking for more continues where the last one ended instead of returning the same lines again.
 */

export interface SearchLine {
  /** Missing where the editor does not report line numbers (JetBrains). */
  n?: number;
  hit: boolean;
  text: string;
}
export interface SearchFile {
  path: string;
  /** Lines next to each other; gaps between them are where the search left lines out. */
  blocks: SearchLine[][];
}
export interface SearchData {
  /** What the result says before the first file. */
  head: string[];
  files: SearchFile[];
  matches: number;
}

export const isFileLine = (line: string) => /^\.\/\S/.test(line);

export function parseSearch(text: string, query?: RegExp): SearchData {
  const head: string[] = [];
  const files: SearchFile[] = [];
  let block: SearchLine[] | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (isFileLine(line)) {
      block = [];
      files.push({ path: line.slice(2), blocks: [block] });
    } else if (files.length === 0) {
      if (line.trim()) head.push(line);
    } else if (line === "--") {
      block = [];
      files[files.length - 1].blocks.push(block);
    } else if (line !== "") {
      const m = /^(\d+)([:-])(.*)$/.exec(line);
      block!.push(
        m
          ? { n: Number(m[1]), hit: m[2] === ":", text: m[3] }
          : { hit: query ? query.test(line) : true, text: line },
      );
    }
  }
  for (const f of files) f.blocks = f.blocks.filter((b) => b.length > 0);
  const known = files.filter((f) => f.blocks.length > 0);
  return {
    head,
    files: known,
    matches: known.reduce((n, f) => n + hitsOf(f).length, 0),
  };
}

export const hitsOf = (f: SearchFile) =>
  f.blocks.flatMap((b) => b.filter((l) => l.hit));

const MAX_LINE = 160;
/** The same indentation tells nothing; what is around the match does. */
function clip(text: string): string {
  const t = text.trim();
  return t.length > MAX_LINE ? `${t.slice(0, MAX_LINE)}…` : t;
}
const showLine = (l: SearchLine) =>
  `${l.n === undefined ? "" : `${l.n}${l.hit ? ":" : "-"} `}${clip(l.text)}`;

export interface RankTargets {
  files: string[];
  names: string[];
  words: string[];
}
const NOISE =
  /(^|\/)(dist|build|out|coverage|vendor|generated|__snapshots__|migrations?|fixtures\/large)(\/|$)|\.(lock|snap|min\.\w+|map|svg|csv)$/i;

/** Files whose path or lines say more about the task first; the rest in the order they came. */
function rank(files: SearchFile[], targets?: RankTargets): SearchFile[] {
  const score = (f: SearchFile) => {
    const path = f.path.toLowerCase();
    let s = NOISE.test(f.path) ? -5 : 0;
    if (!targets) return s;
    for (const t of targets.files) if (path.endsWith(t.toLowerCase())) s += 6;
    for (const w of targets.words) if (path.includes(w)) s += 1.5;
    const lines = hitsOf(f)
      .map((l) => l.text)
      .join("\n");
    const lower = lines.toLowerCase();
    for (const n of targets.names) if (lines.includes(n)) s += 2;
    for (const w of targets.words) if (lower.includes(w)) s += 0.3;
    return s;
  };
  return files
    .map((f, i) => ({ f, i, s: score(f) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.f);
}

/** So many matches of one file before the next file gets its turn. */
const PER_FILE = 3;
const SAYS_LITTLE =
  /^\s*(import\b|from\b|export \* from|require\(|\/\/|\/?\*|#|<!--)/;

/** The matches of a file that are shown first: what is no import and no comment, in file order. */
function firstOf(f: SearchFile): [SearchLine[], SearchLine[]] {
  const hits = hitsOf(f);
  const chosen = new Set(
    [
      ...hits.filter((l) => !SAYS_LITTLE.test(l.text)),
      ...hits.filter((l) => SAYS_LITTLE.test(l.text)),
    ].slice(0, PER_FILE),
  );
  return [
    hits.filter((l) => chosen.has(l)),
    hits.filter((l) => !chosen.has(l)),
  ];
}

export interface SearchPage {
  text: string;
  page: number;
  pages: number;
  shown: number;
  complete: boolean;
}

/**
 * One page. Few matches come with the lines around them and as one page; many come as path, line
 * and excerpt, the most relevant files first and at first three of each.
 */
export function searchPage(
  data: SearchData,
  maxTokens: number,
  page = 1,
  targets?: RankTargets,
): SearchPage {
  const total = `${data.matches} match${data.matches === 1 ? "" : "es"} in ${data.files.length} file${data.files.length === 1 ? "" : "s"}`;
  const head = data.head.join("\n") || total;
  const all = [
    head,
    ...data.files.flatMap((f) => [
      `./${f.path}`,
      ...f.blocks.flatMap((b, i) => [
        ...(i > 0 ? ["--"] : []),
        ...b.map(showLine),
      ]),
    ]),
  ].join("\n");
  if (estimateTokens(all) <= maxTokens)
    return {
      text: all,
      page: 1,
      pages: 1,
      shown: data.matches,
      complete: true,
    };

  const ranked = rank(data.files, targets);
  const queue: { f: SearchFile; lines: SearchLine[] }[] = [
    ...ranked.map((f) => ({ f, lines: firstOf(f)[0] })),
    ...ranked.map((f) => ({ f, lines: firstOf(f)[1] })),
  ].filter((x) => x.lines.length > 0);
  // room for the head, the list of files and the note on how to go on
  const room = Math.max(80, maxTokens * 0.7);
  const pages: { out: string[]; files: Set<string>; hits: number }[] = [
    { out: [], files: new Set(), hits: 0 },
  ];
  let used = 0;
  for (const { f, lines } of queue) {
    let named = false;
    for (const l of lines) {
      const line = showLine(l);
      const cost = estimateTokens(`${named ? "" : `./${f.path}\n`}${line}\n`);
      if (used + cost > room && used > 0) {
        pages.push({ out: [], files: new Set(), hits: 0 });
        used = 0;
        named = false;
      }
      const now = pages[pages.length - 1];
      if (!named) {
        const n = hitsOf(f).length;
        now.out.push(`./${f.path}${n > lines.length ? ` (${n} matches)` : ""}`);
        now.files.add(f.path);
        named = true;
      }
      now.out.push(line);
      now.hits++;
      used += cost;
    }
  }
  const at = Math.min(Math.max(1, page), pages.length);
  const chosen = pages[at - 1];
  const out = [head, ...chosen.out];
  if (at === 1) {
    // where else: the names cost little and often answer the question
    const rest = ranked.filter((f) => !chosen.files.has(f.path));
    let left = maxTokens - estimateTokens(out.join("\n")) - 20;
    const names: string[] = [];
    for (const f of rest) {
      const name = `${f.path} (${hitsOf(f).length})`;
      left -= estimateTokens(`${name}, `);
      if (left < 0) break;
      names.push(name);
    }
    if (names.length > 0)
      out.push(
        `Also in: ${names.join(", ")}${names.length < rest.length ? `, and ${rest.length - names.length} more files` : ""}`,
      );
  }
  return {
    text: out.join("\n"),
    page: at,
    pages: pages.length,
    shown: chosen.hits,
    complete: false,
  };
}
