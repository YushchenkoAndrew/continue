/**
 * The part of a repository a request is about, as text of a fixed size: files in their order, why
 * they are there, how sure that is, and what to look at in them. For finding one's way, not for
 * editing: what is changed has to be read.
 */
import type { IDE } from "../..";
import {
  CHANGE_ROLES,
  ContextGroup,
  inferRole,
  renderContextFileLine,
  renderContextGroups,
} from "../../util/contextMap";
import { estimateTokens } from "../../util/tokenEstimate";
import { outlineRows } from "../symbols/resolve";
import { symbolIndex } from "../symbols/SymbolIndexService";
import { wordsIn } from "./facts";
import { ProjectIndex, toFileUri } from "./projectIndex";
import { Ranked, Ranking } from "./rank";

const MAX: Record<ContextGroup, number> = { change: 8, related: 6, similar: 4 };
const MAX_TESTS = 5;
/** Files that are opened for exact lines of their symbols. */
const MAX_OPENED = 6;

/** Longer maps found little more in the measurements; a small context gets less. */
export const mapTokens = (contextLength = 8192) =>
  Math.round(Math.min(800, Math.max(300, contextLength / 40)));

export interface TaskMap {
  text: string;
  tokens: number;
  shown: Ranked[];
}

/** `~` stands before what was concluded from words or names and not read from the code. */
const why = (f: Ranked) =>
  f.reasons
    .slice(0, 3)
    .map((r) => `${r.trust === "verified" ? "" : "~"}${r.text}`)
    .join("; ");

const OVER_IMPORTS = /^import(?:s|ed by) /;
/** Reached over imports only, a file belongs to the surroundings of the others. */
function groupOf(f: Ranked, first: number): ContextGroup {
  const own = f.reasons.some((r) => !OVER_IMPORTS.test(r.text));
  if (own && f.score >= first * 0.35) return "change";
  if (f.score >= first * 0.35 && CHANGE_ROLES.has(inferRole(f.path)))
    return "change";
  return f.reasons.some((r) => OVER_IMPORTS.test(r.text))
    ? "related"
    : "similar";
}

/** Path as the tools take it: absolute only where several folders have such a file. */
function placeOf(f: Ranked, all: ProjectIndex[]): string {
  const same = all.filter((i) => i !== f.index && i.facts.has(f.path)).length;
  return same > 0
    ? decodeURIComponent(new URL(toFileUri(f.index, f.path)).pathname)
    : f.path;
}

async function symbolsOf(
  ide: IDE,
  f: Ranked,
  request: Set<string>,
): Promise<string> {
  try {
    const uri = toFileUri(f.index, f.path);
    const file = await symbolIndex.load(ide, uri, await ide.readFile(uri));
    if (file.index.status === "unsupported" || file.index.status === "error")
      throw new Error("not known");
    const rows = outlineRows(file.index)
      .filter((r) => r.depth <= 1)
      .map((r) => ({
        r,
        n:
          wordsIn(r.node.name).filter((w) => request.has(w)).length +
          (r.depth === 0 && r.node.kind !== "constant" ? 0.5 : 0),
      }));
    const some = rows.filter((x) => x.n >= 1);
    const best = [...(some.length > 0 ? some : rows)]
      .sort((a, b) => b.n - a.n)
      .slice(0, some.length > 0 ? 5 : 3)
      .filter((x) => x.n > 0);
    return rows
      .filter((x) => best.includes(x))
      .map(({ r }) => {
        const from = r.declarations[0].range.startLine + 1;
        const to = r.declarations.at(-1)!.range.endLine + 1;
        return `${r.node.kind} ${r.node.name} ${from === to ? from : `${from}-${to}`}`;
      })
      .join(", ");
  } catch {
    // no parser for it: names by pattern, with the line they are on
    const found = f.index.facts.get(f.path)?.declared ?? [];
    return found
      .filter((d) => f.symbols.includes(d.name))
      .map((d) => `~${d.name} ${d.line}`)
      .join(", ");
  }
}

export async function taskMap(
  ide: IDE,
  ranking: Ranking,
  request: string,
  o: {
    tokens: number;
    snippets?: Map<string, { range?: string; snip?: string }>;
  },
): Promise<TaskMap> {
  const words = new Set(wordsIn(request));
  const all = [
    ...new Set([...ranking.files, ...ranking.tests].map((f) => f.index)),
  ];
  const first = ranking.files[0]?.score ?? 0;
  const groups: Record<ContextGroup, string[]> = {
    change: [],
    related: [],
    similar: [],
  };
  const shown: Ranked[] = [];
  // a request that names nothing gets fewer guesses
  const least = first * (ranking.confidence < 0.3 ? 0.35 : 0.12);
  // which test belongs to it is asked in most tasks: it has its own share, also of a short map
  const forTests =
    ranking.tests.length > 0 ? Math.min(200, Math.round(o.tokens * 0.25)) : 0;
  let left = o.tokens - 40 - forTests;
  let opened = 0;
  for (const f of ranking.files) {
    if (f.score < least) break;
    const group = groupOf(f, first);
    if (groups[group].length >= MAX[group]) continue;
    const hit = o.snippets?.get(f.path);
    const symbols =
      opened < MAX_OPENED && left > 80 ? await symbolsOf(ide, f, words) : "";
    if (symbols) opened++;
    const line = renderContextFileLine(
      { path: placeOf(f, all), role: inferRole(f.path), group, why: why(f) },
      { range: hit?.range, snip: symbols || hit?.snip },
    );
    const size = estimateTokens(line) + 1;
    if (size > left) {
      if (left < 25) break;
      continue;
    }
    left -= size;
    groups[group].push(line);
    shown.push(f);
  }
  const lines = renderContextGroups(groups);
  const tests: string[] = [];
  left += forTests;
  for (const t of ranking.tests.slice(0, MAX_TESTS)) {
    const line = `  ${placeOf(t, all)}  — ${why(t)}`;
    const size = estimateTokens(line) + 1;
    if (size > left) break;
    left -= size;
    tests.push(line);
    shown.push(t);
  }
  if (tests.length > 0)
    lines.push("Tests, fixtures and factories (not run):", ...tests);
  if (lines.some((l) => l.includes("~")))
    lines.push(
      "(~: concluded from words or names; the rest is read from the code)",
    );
  const text = lines.join("\n");
  return { text, tokens: estimateTokens(text), shown };
}
