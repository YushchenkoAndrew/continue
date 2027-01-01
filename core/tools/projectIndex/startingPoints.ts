import { hasTestName, testSubject } from "../../util/testFile";
import type { IDE } from "../..";
import { isTestTask } from "../../util/taskLedger";
import { extractTaskTerms } from "../../util/taskTerms";
import {
  getProjectIndex,
  ProjectIndex,
  toFileUri,
  toRelative,
} from "./projectIndex";

/**
 * What a task obviously begins with, so that the model does not spend its first steps on finding it:
 * the commit and the files the request names, and for a test task the test file it belongs to with
 * the seeds, fixtures and factories that file uses. From names and imports alone, no model is asked.
 *
 * If the right test file is not clear, none is given: a wrong one costs more than a search.
 */
export interface StartingPoints {
  /** Revision for git_show. */
  commit?: string;
  files: {
    path: string;
    why: string;
    tokens: number;
    /** It comes as an outline when all of it is asked for. */
    long?: boolean;
  }[];
  /** Files that were looked at to choose these. */
  considered: number;
}

const COMMIT =
  /\b(?:last|latest|newest|recent|previous|this|my|the)\s+(?:\w+\s+)?commit\b/i;
/** In capitals: "the export has no head" is about something else. */
const HEAD = /\bHEAD\b/;
const HASH = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/;
/** What tests are made of. */
const SUPPORT =
  /(?:^|[/._-])(?:seeds?|fixtures?|factor(?:y|ies)|mocks?|stubs?|builders?)(?=[/._-])/i;
/** Used by this many files, it is part of every test and tells nothing about this one. */
const COMMON = 15;
const TOKENS_PER_CHAR = 1 / 3.2;
const MOST_FILES = 6;
/** About what the outline of a file takes that is too long to be returned as a whole. */
const OUTLINE = 1500;

const stem = (w: string) => w.replace(/(?:ies)$/, "y").replace(/s$/, "");
const wordsOf = (s: string) =>
  s
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2);
const NOISE = new Set(
  "test tests spec specs e2e unit integration src the and for create add with that this from make want style same other correct".split(
    " ",
  ),
);

/** Path parts of the routes in a request: `GET /v1/requests/:id` is about `requests`. */
function routeWords(request: string): Set<string> {
  const out = new Set<string>();
  for (const m of request.matchAll(/(?:^|[\s"'`(])((?:\/[\w:{}.-]+){1,8})/g))
    for (const part of m[1].split("/"))
      if (/^[a-z][\w-]{2,}$/i.test(part) && !/^v\d+$|^api$/i.test(part))
        for (const w of wordsOf(part)) out.add(stem(w));
  return out;
}

/** The test file a request is about; undefined when it is not clear. */
export function chooseSpec(
  request: string,
  specs: string[],
): string | undefined {
  const route = routeWords(request);
  // `/v1/requests` is more likely in `src/v1/requests` than in `src/requests`
  const version = /\/(v\d+)\//i.exec(request)?.[1].toLowerCase();
  const said = new Set(
    wordsOf(request)
      .filter((w) => !NOISE.has(w))
      .map(stem),
  );
  const e2e = route.size > 0 || /\be2e\b|autotest/i.test(request);
  // asked for an e2e test, a unit test of the same name is not what it belongs to
  const ends = specs.filter((p) => /e2e/i.test(p));
  if (/\be2e\b/i.test(request) && ends.length > 0) specs = ends;
  const weigh = (w: string) => (route.has(w) ? 3 : said.has(w) ? 1 : 0);
  const scored = specs
    .map((path) => {
      const at = path.lastIndexOf("/");
      const name = wordsOf(path.slice(at + 1).replace(/\.[^.]+$/, ""))
        .filter((w) => !NOISE.has(w))
        .map(stem);
      const dirs = new Set(wordsOf(path.slice(0, at)).map(stem));
      const hit = name.reduce((n, w) => n + weigh(w), 0);
      // a name that says more than the request is about something else
      const score =
        (2 * hit) / (1 + name.filter((w) => weigh(w) === 0).length) +
        [...dirs].reduce((n, w) => n + (route.has(w) ? 1 : 0), 0) +
        (version && path.toLowerCase().includes(`/${version}/`) ? 3 : 0) +
        (e2e && /e2e/i.test(path) ? 1 : 0);
      return { path, score: hit > 0 ? score : 0 };
    })
    .sort((a, b) => b.score - a.score);
  const [best, next] = scored;
  if (!best || best.score < 4) return undefined;
  return !next || next.score <= best.score * 0.8 ? best.path : undefined;
}

const BARREL = /(^|\/)index\.[cm]?[jt]sx?$/;
/** Files that are opened to see where a name comes from. */
const MOST_LOOKED_INTO = 20;

/** Names an import or re-export statement mentions, as they are called in the other file. */
function namesIn(statement: string): string[] | undefined {
  const braces = /\{([^}]*)\}/.exec(statement);
  return braces?.[1]
    .split(",")
    .map(
      (n) =>
        n
          .replace(/^\s*type\s+/, "")
          .trim()
          .split(/\s+as\s+/)[0],
    )
    .filter(Boolean);
}

/**
 * Seeds, fixtures and factories a test file uses, nearest first; through a seed one step further.
 * An `index` file only passes things on: of what it lists count the files the imported names are in.
 */
export async function supportOf(
  spec: string,
  index: ProjectIndex,
  read: (path: string) => Promise<string>,
): Promise<string[]> {
  let looks = MOST_LOOKED_INTO;
  const text = async (path: string) => {
    if (looks-- <= 0) return "";
    return read(path).catch(() => "");
  };
  const statementAt = (content: string, line: number) =>
    content
      .split("\n")
      .slice(line - 1, line + 40)
      .join("\n")
      .split(/\bfrom\s*["']/)[0];

  /** Files behind an `index` that hold these names. */
  const behind = async (
    barrel: string,
    names: string[],
    seen: string[] = [],
  ): Promise<string[]> => {
    if (seen.includes(barrel) || seen.length > 2) return [];
    const content = await text(barrel);
    const out: string[] = [];
    for (const e of index.importsOf.get(barrel) ?? []) {
      const statement = statementAt(content, e.line);
      const listed = namesIn(statement);
      const wanted = listed ? names.filter((n) => listed.includes(n)) : names;
      if (wanted.length === 0) continue;
      if (BARREL.test(e.to))
        out.push(...(await behind(e.to, wanted, [...seen, barrel])));
      else if (listed) out.push(e.to);
      else {
        const there = await text(e.to);
        if (
          wanted.some((n) =>
            new RegExp(
              `\\bexport\\s+(?:default\\s+)?(?:abstract\\s+|async\\s+)?(?:class|const|let|function|enum|type|interface)\\s+${n.replace(/\$/g, "\\$")}\\b`,
            ).test(there),
          )
        )
          out.push(e.to);
      }
    }
    return out;
  };

  const direct = async (file: string) => {
    const edges = index.importsOf.get(file) ?? [];
    const content = edges.some((e) => BARREL.test(e.to))
      ? await text(file)
      : "";
    const to: string[] = [];
    for (const e of edges) {
      if (!BARREL.test(e.to)) to.push(e.to);
      else {
        const names = namesIn(statementAt(content, e.line));
        // `import * as x` and a default import do not say what is meant
        if (names) to.push(...(await behind(e.to, names)));
      }
    }
    return to.filter(
      (f) =>
        SUPPORT.test(f) &&
        !hasTestName(f) &&
        f !== spec &&
        (index.importedBy.get(f)?.length ?? 0) <= COMMON,
    );
  };
  const out = new Set(await direct(spec));
  for (const f of [...out]) for (const g of await direct(f)) out.add(g);
  // fixtures before factories: they say what there is, factories how it is made
  const rank = (p: string) => (/factor/i.test(p) ? 1 : 0);
  return [...out].sort((a, b) => rank(a) - rank(b));
}

/** The test file with the name of a source file, the nearest one if there are several. */
export function testOf(path: string, files: string[]): string | undefined {
  const at = path.lastIndexOf("/");
  const name = path.slice(at + 1).replace(/\.[^.]+$/, "");
  const shared = (f: string) => {
    let n = 0;
    while (n < f.length && f[n] === path[n]) n++;
    return n;
  };
  return files
    .filter((f) => f !== path && hasTestName(f) && testSubject(f) === name)
    .sort((a, b) => shared(b) - shared(a))[0];
}

export async function startingPoints(
  ide: IDE,
  request: string,
  /** Tokens the files may take together. */
  budget: number,
  /** Tokens from which on a file comes as an outline. */
  perFile: number,
  /** Also the tests of the files that are named. */
  withTests = false,
): Promise<StartingPoints> {
  const commit =
    request.match(HASH)?.[0] ??
    (COMMIT.test(request) || HEAD.test(request) ? "HEAD" : undefined);
  const terms = extractTaskTerms(request);
  const test = isTestTask(request);
  if (!test && terms.paths.length === 0)
    return { commit, files: [], considered: 0 };

  const index = await getProjectIndex(ide);
  const wanted: { path: string; why: string }[] = [];
  const want = (path: string | undefined, why: string) => {
    if (path && !wanted.some((w) => w.path === path))
      wanted.push({ path, why });
  };
  for (const p of terms.paths.slice(0, 4)) {
    const rel = toRelative(index, p);
    const found = index.files.filter((f) => f === rel || f.endsWith(`/${rel}`));
    if (found.length === 1) want(found[0], "named in the request");
  }
  if (withTests)
    for (const w of [...wanted]) {
      const spec = !hasTestName(w.path) && testOf(w.path, index.sourceFiles);
      if (spec)
        want(spec, `tests ${w.path.slice(w.path.lastIndexOf("/") + 1)}`);
    }
  const specs = test ? index.sourceFiles.filter((f) => hasTestName(f)) : [];
  if (test) {
    const spec =
      wanted.find((w) => hasTestName(w.path))?.path ??
      chooseSpec(request, specs);
    if (spec) {
      want(spec, "the tests of what the request is about");
      const about = new Set(wordsOf(request).map(stem));
      const near = await supportOf(spec, index, (path) =>
        ide.readFile(toFileUri(index, path)),
      );
      const said = (p: string) =>
        wordsOf(p.slice(p.lastIndexOf("/") + 1)).filter((w) =>
          about.has(stem(w)),
        ).length;
      for (const f of near.sort((a, b) => said(b) - said(a)))
        want(f, `used by ${spec.slice(spec.lastIndexOf("/") + 1)}`);
    }
  }

  const files: StartingPoints["files"] = [];
  let left = budget;
  for (const w of wanted) {
    if (files.length >= MOST_FILES) break;
    let size: number;
    try {
      size = (await ide.readFile(toFileUri(index, w.path))).length;
    } catch {
      continue;
    }
    const whole = Math.ceil(size * TOKENS_PER_CHAR);
    const tokens = whole > perFile ? OUTLINE : whole;
    if (tokens > left) continue;
    left -= tokens;
    files.push({ ...w, tokens, ...(whole > perFile && { long: true }) });
  }
  return { commit, files, considered: specs.length + wanted.length };
}
