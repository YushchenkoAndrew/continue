/**
 * Which lines of a long result matter for a task, decided from the words of the request. No model:
 * the same request and text always give the same lines. Used where a result has to be shortened.
 */

export interface TaskTargets {
  /** `/v1/requests`, without parameters */
  endpoints: string[];
  /** names as they are written in code, and quoted keys */
  names: string[];
  files: string[];
  words: string[];
}

const STOP = new Set(
  "about above add after again all also and any are autotest been before being below branch but can check commit containing could create data does done each file files find fix following for from get has have here how inspect into its just last like look made make more must need new not now one only other out over page please put same see should show some style test tests than that the their them then there these they this those too under use using want was way were what when where which while who will with would write you your".split(
    " ",
  ),
);
const singular = (w: string) =>
  w.length > 4 && /[^s]s$/.test(w) ? w.slice(0, -1) : w;
const unique = (list: string[], max: number) =>
  [...new Set(list)].filter(Boolean).slice(0, max);

/** What a request is about: endpoints, names, files and the words that carry meaning. */
export function taskTargets(request: string): TaskTargets {
  const endpoints = [
    ...request.matchAll(/(?<![\w.])\/[a-z][\w-]*(?:\/[\w:{}.$-]+)+/gi),
  ]
    .map((m) => m[0].split(/\/[:{$]/)[0].replace(/[.,]$/, ""))
    .filter((e) => !/\.\w{1,5}$/.test(e));
  const files = [
    ...request.matchAll(/(?:[\w.-]+\/)*[\w-]+(?:\.[\w-]+)*\.[a-z]{1,5}\b/g),
  ]
    .map((m) => m[0])
    .filter((f) => /\.(\w*[a-z]\w*)$/.test(f) && !/^(e|i)\.\w$/.test(f));
  const names = [
    ...[...request.matchAll(/['"`]([\w.-]{2,40})['"`]/g)].map((m) => m[1]),
    ...(request.match(/\b[a-z]+(?:[A-Z][a-z0-9]*)+\b/g) ?? []),
    ...(request.match(/\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+\b/g) ?? []),
    ...(request.match(/\b\w+_\w+\b/g) ?? []),
  ];
  const words = request
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w))
    .map(singular);
  return {
    endpoints: unique(endpoints, 5),
    names: unique(names, 15),
    files: unique(files, 10),
    words: unique(words, 30),
  };
}

const DECLARATION =
  /^\s*(?:\d+\|\s*)?(?:export|public|class|interface|type|enum|def|func|fn|async function|function|describe|suite|@(?:Get|Post|Put|Patch|Delete|Controller))\b/;

/**
 * The lines of `text` that say most about the targets, in their order, with a gap mark between
 * them. A word that is on every line says nothing, so words count by how rare they are in this text.
 */
export function excerpt(
  text: string,
  targets: TaskTargets,
  maxChars: number,
): string {
  const lines = text.split("\n");
  const lower = lines.map((l) => l.toLowerCase());
  const score = new Array<number>(lines.length).fill(0);
  const weigh = (terms: string[], weight: number) => {
    for (const term of terms) {
      const t = term.toLowerCase();
      const hits = lower.flatMap((l, i) => (l.includes(t) ? [i] : []));
      for (const i of hits) score[i] += weight / Math.sqrt(hits.length);
    }
  };
  weigh(targets.endpoints, 6);
  weigh(targets.names, 3);
  weigh(targets.words, 2);
  lines.forEach((l, i) => {
    if (DECLARATION.test(l)) score[i] += 0.25;
  });
  const order = score
    .map((s, i) => ({ s, i }))
    .filter((x) => x.s > 0.2)
    .sort((a, b) => b.s - a.s || a.i - b.i);
  const keep = new Set<number>();
  let used = 0;
  // lines that differ only in numbers (rows of a table, generated cases) say the same
  const shapes = new Map<string, number>();
  const take = (i: number) => {
    if (i < 0 || i >= lines.length || keep.has(i) || !lines[i].trim()) return;
    const size = Math.min(lines[i].length, MAX_LINE) + 1;
    if (used + size > maxChars) return;
    const shape = lines[i].replace(/\d+/g, "#");
    const seen = shapes.get(shape) ?? 0;
    if (seen >= 2) return;
    shapes.set(shape, seen + 1);
    keep.add(i);
    used += size;
  };
  for (const { i, s } of order) {
    take(i);
    // the neighbours of a strong hit belong to it
    if (s >= 1.5) {
      take(i - 1);
      take(i + 1);
    }
  }
  const out: string[] = [];
  let last = -1;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (last >= 0 && i > last + 1) out.push("  …");
    out.push(
      lines[i].length > MAX_LINE ? `${lines[i].slice(0, MAX_LINE)}…` : lines[i],
    );
    last = i;
  }
  return out.join("\n");
}
const MAX_LINE = 180;
