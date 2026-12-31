/**
 * Which files of a repository a request is about, without asking a model: words, names, imports,
 * tests, what changed and what is known already, put together into one order with the reasons.
 *
 * The weights were chosen on one half of the questions in bench/labels.json and measured on the other.
 */
import { extractTaskTerms } from "../../util/taskTerms";
import { taskTargets } from "../../util/relevance";
import { countOf, FileFacts, hashWord, wordsIn } from "./facts";
import { Edge, ProjectIndex, toRelative } from "./projectIndex";

/** How far a reason can be trusted. */
export type Trust =
  /** read from an import statement, a declaration or a path that is there */
  | "verified"
  /** from words, names that are alike, or an embedding */
  | "inferred";

export interface Reason {
  text: string;
  trust: Trust;
}
export interface Ranked {
  index: ProjectIndex;
  path: string;
  score: number;
  reasons: Reason[];
  test: boolean;
  /** Declarations whose names the request has, or words of it. */
  symbols: string[];
}

export interface Signals {
  /** Files with a meaning close to the request, best first (embeddings). */
  semantic?: { path: string; range?: string }[];
  /** Named by the caller or open in the editor. */
  given?: string[];
  current?: string;
  /** Not committed yet. */
  changed?: string[];
  /** Read in this task already. */
  known?: string[];
}

export interface Ranking {
  files: Ranked[];
  tests: Ranked[];
  /** How clearly the first ones stand out, 0 to 1; low means that the request names nothing. */
  confidence: number;
  considered: number;
  /** Files that came in only over an import. */
  expanded: number;
}

export const TEST_FILE =
  /[._-](?:test|spec|vitest)\.\w+$|(?:^|\/)test_[^/]+\.py$|_test\.(?:go|py|rb)$|(?:^|\/)(?:tests?|__tests__|e2e|testdata)\//i;
/** What tests are made of; shown with the tests. */
const SUPPORT =
  /(?:^|[/._-])(?:seeds?|fixtures?|factor(?:y|ies)|mocks?|stubs?|builders?)(?=[/._-])/i;

export const WEIGHTS = {
  base: 2,
  dir: 0.5,
  declared: 2.5,
  k1: 0.8,
  b: 0.6,
  /** a name of the request that a file declares */
  names: 1.4,
  semantic: 0.8,
  graph: 0.45,
  near: 0.35,
  generated: 0.3,
  deprecated: 0.45,
  current: 0.15,
  changed: 0.12,
  known: 0.08,
};

const IN = { name: 1, folder: 2, declared: 4 };
const placeWeight = (places: number) =>
  Math.max(
    places & IN.name ? WEIGHTS.base : 0,
    places & IN.folder ? WEIGHTS.dir : 0,
    places & IN.declared ? WEIGHTS.declared : 0,
  );
const fields = new WeakMap<FileFacts, Map<number, number>>();
/** Where a word stands besides the text: these places count for more. */
function fieldWords(path: string, facts: FileFacts): Map<number, number> {
  let out = fields.get(facts);
  if (out) return out;
  out = new Map();
  const put = (text: string, place: number) => {
    for (const w of new Set(wordsIn(text))) {
      const h = hashWord(w);
      out!.set(h, (out!.get(h) ?? 0) | place);
    }
  };
  const at = path.lastIndexOf("/");
  put(path.slice(at + 1).replace(/\.\w+$/, ""), IN.name);
  put(path.slice(0, at), IN.folder);
  for (const d of facts.declared) put(d.name, IN.declared);
  fields.set(facts, out);
  return out;
}

/** What says most about the request first. */
const FIRST =
  /^(?:(named in)|(declares)|(named after)|(similar)|(imports|imported)|(beside)|(has the))/;
const order = (r: Reason) => {
  const m = FIRST.exec(r.text);
  return m ? m.slice(1).findIndex(Boolean) : 9;
};

const baseOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const stemOf = (p: string) => baseOf(p).split(".")[0].toLowerCase();

export function rankFiles(
  indexes: ProjectIndex[],
  request: string,
  signals: Signals = {},
): Ranking {
  const terms = extractTaskTerms(request);
  const targets = taskTargets(request);
  const names = new Set([...terms.identifiers, ...targets.names]);
  // what stands in a route or a name is what the request is about
  const strong = new Set(
    [...names, ...targets.endpoints].flatMap((n) => wordsIn(n)),
  );
  const asked = new Map<string, number>();
  for (const w of wordsIn(request))
    asked.set(w, Math.min(2, (asked.get(w) ?? 0) + (strong.has(w) ? 1 : 0.6)));

  interface Row {
    index: ProjectIndex;
    path: string;
    facts: FileFacts;
    lexical: number;
    hits: number;
  }
  const rows: Row[] = [];
  let total = 0;
  for (const index of indexes)
    for (const path of index.sourceFiles) {
      const facts = index.facts.get(path);
      if (!facts) continue;
      total += facts.size;
      rows.push({ index, path, facts, lexical: 0, hits: 0 });
    }
  const average = Math.max(1, total / Math.max(1, rows.length));
  const at = new Map<ProjectIndex, Map<string, Row>>();
  for (const r of rows)
    (at.get(r.index) ?? at.set(r.index, new Map()).get(r.index)!).set(
      r.path,
      r,
    );

  // --- words
  let most = 0;
  for (const [word, weight] of asked) {
    const h = hashWord(word);
    const found: [Row, number][] = [];
    for (const r of rows) {
      const n =
        countOf(r.facts.words, h) +
        placeWeight(fieldWords(r.path, r.facts).get(h) ?? 0);
      if (n > 0) found.push([r, n]);
    }
    if (found.length === 0) continue;
    const idf = Math.log(
      1 + (rows.length - found.length + 0.5) / (found.length + 0.5),
    );
    for (const [r, n] of found) {
      const long = 1 - WEIGHTS.b + (WEIGHTS.b * r.facts.size) / average;
      r.lexical +=
        (weight * idf * n * (WEIGHTS.k1 + 1)) / (n + WEIGHTS.k1 * long);
      r.hits++;
      most = Math.max(most, r.lexical);
    }
  }

  const out = new Map<Row, Ranked>();
  const add = (r: Row, score: number, reason?: Reason) => {
    let e = out.get(r);
    if (!e) {
      e = {
        index: r.index,
        path: r.path,
        score: 0,
        reasons: [],
        test: TEST_FILE.test(r.path) || SUPPORT.test(r.path),
        symbols: [],
      };
      out.set(r, e);
    }
    e.score += score;
    if (reason && !e.reasons.some((x) => x.text === reason.text))
      e.reasons.push(reason);
  };
  const penalty = (r: Row) =>
    r.facts.mark === "generated" && !/generat/i.test(request)
      ? WEIGHTS.generated
      : r.facts.mark === "deprecated" &&
          !/\b(?:deprecat|legacy|old)/i.test(request)
        ? WEIGHTS.deprecated
        : 1;
  const byWords = rows
    .filter((r) => r.lexical > 0)
    .map((r) => ({ r, s: (r.lexical / most) * penalty(r) }))
    .sort((a, b) => b.s - a.s || a.r.path.localeCompare(b.r.path));
  for (const { r, s } of byWords.slice(0, 80)) add(r, s);

  // --- paths and names that are written in the request
  const find = (p: string): Row | undefined => {
    for (const index of indexes) {
      const own = at.get(index)!;
      const rel = toRelative(index, p);
      const exact = own.get(rel);
      if (exact) return exact;
      const ends = [...own.keys()].filter((f) => f.endsWith(`/${rel}`));
      if (ends.length === 1) return own.get(ends[0]);
    }
    return undefined;
  };
  for (const p of new Set([...(signals.given ?? []), ...terms.paths])) {
    const r = find(p);
    if (r) add(r, 3, { text: "named in the request", trust: "verified" });
  }
  if (names.size > 0) {
    const declaring = new Map<string, Row[]>();
    for (const r of rows)
      for (const d of r.facts.declared)
        if (names.has(d.name))
          (
            declaring.get(d.name) ?? declaring.set(d.name, []).get(d.name)!
          ).push(r);
    for (const [name, where] of declaring)
      for (const r of where.slice(0, 6))
        add(r, (WEIGHTS.names / Math.sqrt(where.length)) * penalty(r), {
          text: `declares ${name}`,
          trust: "verified",
        });
  }

  // --- meaning
  const meant = new Set<Row>();
  (signals.semantic ?? []).forEach((h) => {
    const r = find(h.path);
    if (!r || meant.has(r)) return;
    add(r, (WEIGHTS.semantic * penalty(r)) / (1 + meant.size * 0.18), {
      text: "similar in meaning",
      trust: "inferred",
    });
    meant.add(r);
  });

  // --- where the user is
  const open = signals.current && find(signals.current);
  if (open)
    add(open, WEIGHTS.current, {
      text: "open in the editor",
      trust: "verified",
    });
  for (const p of signals.changed ?? []) {
    const r = find(p);
    if (r && out.has(r))
      add(r, WEIGHTS.changed, {
        text: "changed, not committed",
        trust: "verified",
      });
  }
  for (const p of signals.known ?? []) {
    const r = find(p);
    if (r && out.has(r)) add(r, WEIGHTS.known);
  }

  // --- what these files import and what imports them
  const before = out.size;
  const seeds = [...out.entries()]
    .filter(([, e]) => !TEST_FILE.test(e.path))
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, 6)
    .map(([r, e]) => ({ r, s: e.score }));
  const top = seeds[0]?.s ?? 0;
  /** A file everything uses says nothing about this request. */
  const usedBy = (index: ProjectIndex, p: string) =>
    (index.importedBy.get(p)?.length ?? 0) +
    (index.behindBy.get(p)?.length ?? 0);
  // several ways to the same file count less and less: files that all import each other would
  // otherwise lift one another above what the request says
  const ways = new Map<Row, { gain: number; reason: Reason }[]>();
  const step = (from: { r: Row; s: number }[], share: number) => {
    const reached: { r: Row; s: number }[] = [];
    for (const { r, s } of from) {
      const own = at.get(r.index)!;
      const go = (
        edges: Edge[] | undefined,
        pick: (e: Edge) => string,
        up: boolean,
      ) => {
        for (const e of (edges ?? []).slice(0, 25)) {
          const to = own.get(pick(e));
          if (!to || to === r) continue;
          const common = usedBy(r.index, up ? r.path : to.path);
          const gain =
            (Math.min(s, top) * share * penalty(to)) /
            Math.max(1, Math.sqrt(common / 3));
          if (gain < 0.03) continue;
          (ways.get(to) ?? ways.set(to, []).get(to)!).push({
            gain,
            reason: {
              text: `${up ? "imports" : "imported by"} ${baseOf(r.path)}`,
              trust: "verified",
            },
          });
          reached.push({ r: to, s: gain });
        }
      };
      go(r.index.importsOf.get(r.path), (e) => e.to, false);
      go(r.index.behind.get(r.path), (e) => e.to, false);
      go(r.index.importedBy.get(r.path), (e) => e.from, true);
      go(r.index.behindBy.get(r.path), (e) => e.from, true);
    }
    return reached;
  };
  const reached = step(seeds, WEIGHTS.graph);
  step(
    reached
      .filter((x) => !seeds.some((s) => s.r === x.r))
      .sort((a, b) => b.s - a.s)
      .slice(0, 10),
    0.5,
  );
  for (const [r, list] of ways) {
    list.sort((a, b) => b.gain - a.gain);
    list.forEach(({ gain, reason }, i) => add(r, gain * 0.4 ** i, reason));
  }
  // same name, another ending: orders.controller.ts, orders.service.ts
  for (const { r, s } of seeds.slice(0, 4)) {
    const same = rows.filter(
      (x) =>
        x !== r &&
        x.index === r.index &&
        stemOf(x.path).length > 3 &&
        stemOf(x.path) === stemOf(r.path) &&
        x.path.slice(0, x.path.lastIndexOf("/")) ===
          r.path.slice(0, r.path.lastIndexOf("/")),
    );
    if (same.length <= 8)
      for (const x of same)
        add(x, Math.min(s, top) * WEIGHTS.near * penalty(x), {
          text: `beside ${baseOf(r.path)}`,
          trust: "inferred",
        });
  }

  // --- what of it the request has words for
  const askedStems = new Set(asked.keys());
  for (const [r, e] of out) {
    e.symbols = r.facts.declared
      .map((d) => ({
        name: d.name,
        n:
          (names.has(d.name) ? 5 : 0) +
          new Set(wordsIn(d.name).filter((w) => askedStems.has(w))).size +
          (d.exported ? 0.5 : 0),
      }))
      .filter((d) => d.n >= 1)
      .sort((a, b) => b.n - a.n)
      .slice(0, 4)
      .map((d) => d.name);
    const has = [...askedStems]
      .filter((w) => fieldWords(r.path, r.facts).has(hashWord(w)))
      .slice(0, 3);
    if (has.length > 0)
      e.reasons.push({
        text: `named after ${has.join(", ")}`,
        trust: "inferred",
      });
    else if (r.hits >= 2 || e.reasons.length === 0)
      e.reasons.push({ text: "has the words", trust: "inferred" });
    e.reasons.sort((a, b) => order(a) - order(b));
  }

  const all = [...out.values()].sort(
    (a, b) => b.score - a.score || a.path.localeCompare(b.path),
  );
  const files = all.filter((e) => !e.test);
  const tests = all.filter((e) => e.test);
  // a test of the first files is more to the point than one that only has the words
  const firsts = new Set(files.slice(0, 6).map((f) => f.path));
  for (const t of tests) {
    const uses = [
      ...(t.index.importsOf.get(t.path) ?? []),
      ...(t.index.behind.get(t.path) ?? []),
    ].filter((e) => firsts.has(e.to)).length;
    t.score *= 1 + 0.3 * Math.min(2, uses);
  }
  tests.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return {
    files,
    tests,
    confidence: confidenceOf(files, asked.size, byWords[0]?.r.hits ?? 0),
    considered: rows.length,
    expanded: out.size - before,
  };
}

function confidenceOf(files: Ranked[], words: number, hits: number): number {
  if (files.length === 0 || words === 0) return 0;
  if (files[0].reasons.some((r) => /^(?:named in|declares)/.test(r.text)))
    return 1;
  const [first] = files;
  const later = files[7]?.score ?? 0;
  const share = Math.min(1, hits / Math.min(words, 6));
  return Math.round(share * (1 - later / first.score / 1.5) * 100) / 100;
}
