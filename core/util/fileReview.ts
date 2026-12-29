import { buildOutline } from "../tools/implementations/outlineCore";
import { inferRole } from "./contextMap";
import { testRows } from "./testRows";

/**
 * What a task knows about a file after its text has left the conversation: which version was seen,
 * what is in it and where, which lines were read under which result, and what was concluded from
 * them. It is put together from the results themselves, without a model, and holds names and line
 * numbers, never source text. It is a guide back to the place, not a substitute for reading it.
 */
export interface FileReview {
  /** `FR3` */
  id: string;
  path: string;
  /** As in `version 4f2a19c0` of the result it is from. */
  version?: string;
  lines?: number;
  role: string;
  /** `354-446 test group details`, the ones that say most about the task first. */
  declares: string[];
  imports: string[];
  /** Ranges that were read, with the id of the result that has them. */
  read: { from: number; to: number; ref: string }[];
  /** The file changed since: places may have moved. */
  stale?: string;
  at: number;
}

const MAX = { declares: 14, imports: 8, read: 8, name: 70 };

export interface SeenFile {
  path: string;
  text: string;
  ref: string;
  first?: number;
  last?: number;
  total?: number;
}

const version = (text: string) =>
  /\bversion ([0-9a-f]{6,8})\b/.exec(text.slice(-400))?.[1] ??
  /\bversion ([0-9a-f]{6,8})\b/.exec(text.slice(0, 400))?.[1];

/** Entries of an outline that core returned instead of the text. */
function fromOutline(text: string): { declares: string[]; imports: string[] } {
  const declares = text.split("\n").flatMap((l) => {
    const m = /^\s*(\d+-\d+) (\S.*?)(?: \(\d+ more inside\))?$/.exec(l);
    return m ? [`${m[1]} ${m[2].slice(0, MAX.name)}`] : [];
  });
  const imports = /^Imports: (.*)$/m.exec(text)?.[1].split(", ") ?? [];
  return { declares, imports };
}

/** The same from numbered source lines. */
function fromSource(text: string, path: string) {
  const lines: string[] = [];
  let offset: number | undefined;
  for (const l of text.split("\n")) {
    const m = /^\s*(\d+)\| ?(.*)$/.exec(l);
    if (!m) continue;
    offset ??= Number(m[1]) - 1;
    lines.push(m[2]);
  }
  const at = offset ?? 0;
  const tests = testRows(lines);
  const rows = [
    ...buildOutline(lines.join("\n"), path).map((e) => ({
      start: e.startLine,
      end: e.endLine,
      text: `${e.kind} ${e.name}`,
    })),
    ...tests,
  ].sort((a, b) => a.start - b.start || b.end - a.end);
  const imports = lines.flatMap((l) => {
    const m =
      /^\s*import\b.*?["']([^"']+)["']/.exec(l) ??
      /\brequire\(["']([^"']+)["']\)/.exec(l) ??
      /^from (\S+) import\b/.exec(l);
    return m ? [m[1]] : [];
  });
  return {
    declares: rows.map(
      (r) => `${r.start + at}-${r.end + at} ${r.text.slice(0, MAX.name)}`,
    ),
    imports,
  };
}

const startOf = (declared: string) => Number(declared.split("-")[0]);
const nameOf = (declared: string) => declared.slice(declared.indexOf(" ") + 1);

/** Adds what a result shows of a file to what was known. Another version replaces it. */
export function reviewed(
  known: FileReview | undefined,
  seen: SeenFile,
  id: string,
  at: number,
  /** Names the task is about: entries that carry one are kept first. */
  wanted: string[] = [],
): FileReview {
  const isOutline = seen.first === undefined;
  const now = version(seen.text);
  const found = isOutline
    ? fromOutline(seen.text)
    : fromSource(seen.text, seen.path);
  const same = known && !known.stale && (!now || known.version === now);
  const all = new Map<string, string>();
  for (const d of [...(same ? known.declares : []), ...found.declares]) {
    // a block that was cut off at the end of a range is not longer than what is known of it
    const key = `${startOf(d)} ${nameOf(d)}`;
    const end = (x: string) => Number(/^\d+-(\d+)/.exec(x)?.[1] ?? 0);
    if (!all.has(key) || end(d) > end(all.get(key)!)) all.set(key, d);
  }
  const list = [...all.values()].filter(
    (d) => !/^\S+ (property|constructor|getter|setter)\b/.test(d),
  );
  const read = same ? [...known.read] : [];
  if (seen.first !== undefined && seen.last !== undefined) {
    const { first, last, ref } = {
      ...seen,
      first: seen.first,
      last: seen.last,
    };
    const covered = read.findIndex((r) => r.from >= first && r.to <= last);
    if (covered >= 0) read.splice(covered, 1);
    read.push({ from: first, to: last, ref });
  }
  // a word that is in every name tells none of them apart
  const lower = list.map((d) => d.toLowerCase());
  const rare = wanted.map((w) => {
    const word = w.toLowerCase();
    return { word, n: lower.filter((d) => d.includes(word)).length };
  });
  const lines = seen.total ?? known?.lines ?? Infinity;
  const score = (d: string) => {
    const from = startOf(d);
    let s = 0;
    for (const { word, n } of rare)
      if (d.toLowerCase().includes(word)) s += 1 / n;
    // what was looked at closely was looked at for a reason
    for (const r of read)
      if (
        r.to - r.from < Math.min(60, lines / 3) &&
        from >= r.from &&
        from <= r.to
      )
        s += 2;
    return s;
  };
  // the most telling first; they are shown in the order of the file
  const declares = list
    .map((d, i) => ({ d, i, s: score(d) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, MAX.declares)
    .map((x) => x.d);
  return {
    id,
    path: seen.path,
    version: now ?? (same ? known.version : undefined),
    lines:
      seen.total ??
      (Number(/: (\d+) lines, about/.exec(seen.text)?.[1]) || undefined) ??
      known?.lines,
    role: inferRole(seen.path),
    declares,
    imports: [
      ...new Set([...(same ? known.imports : []), ...found.imports]),
    ].slice(0, MAX.imports),
    read: read.slice(-MAX.read),
    at,
  };
}

/** For the model: one file in a few lines. */
export function renderReview(
  r: FileReview,
  findings: string[] = [],
  long = false,
): string {
  const head = `${r.id} ${r.path}${r.lines ? ` (${r.lines} lines${r.version ? `, version ${r.version}` : ""})` : ""}${r.stale ? ` STALE, ${r.stale}: line numbers may have moved` : ""}`;
  const parts = [
    r.read.length
      ? `read ${r.read.map((x) => `${x.from}-${x.to} (${x.ref})`).join(", ")}`
      : "only its outline was seen",
    r.declares.length
      ? `has ${r.declares
          .slice(0, long ? MAX.declares : 5)
          .sort((a, b) => startOf(a) - startOf(b))
          .join("; ")}${!long && r.declares.length > 5 ? "; …" : ""}`
      : "",
    long && r.imports.length ? `imports ${r.imports.join(", ")}` : "",
    ...findings,
  ].filter(Boolean);
  return `${head}: ${parts.join(". ")}`;
}
