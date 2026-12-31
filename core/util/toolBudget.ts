import {
  BuiltInToolNames as T,
  DATA_TOOL_NAMES,
  DATABASE_TOOL_NAMES,
} from "../tools/builtIn";

/**
 * The list of tools stands in every request. With all of them it takes about 8,000 tokens, which is
 * nothing to speak of in 64K and half of everything in 16K. Where it would take more than a third,
 * the tools go that another one can stand in for, in this order, until it fits. `find_capabilities`
 * stays: it is the way to all that is not in the list. Tools of the user and
 * of MCP servers stay: they were added on purpose. The list is the same for a whole conversation;
 * it only gets longer, when a message of the user is about one that is missing.
 *
 * Tools for a subject of their own (databases, data, research, the system, an API …) are left out in
 * any context until they are wanted: by a message of the user, or by a search with `find_capabilities`,
 * whose ranking is in core/capabilities/catalog.ts.
 */
const MOST = 1 / 3;

/** First to go first, with the words that say that it is wanted after all. */
const SPARE: [names: string[], wanted: RegExp][] = [
  [
    [T.DraftCapability, T.ChangeCapability, T.RunWorkflow],
    /\b(?:skill|workflow|custom tool|make (?:me )?a tool|reusable)/i,
  ],
  [
    [T.GitBlame, T.GitSearchCommits, T.GitFileHistory, T.GitBranches],
    /\b(?:blame|who (?:changed|wrote)|histor|branch|commits|regression|since when)/i,
  ],
  [
    [T.WebSearch, T.FetchUrl],
    /\b(?:https?:|web|internet|online|search for|docs of|latest version)/i,
  ],
  [
    [
      T.GetHoverInfo,
      T.GetTypeDefinition,
      T.GetCallHierarchy,
      T.GetImplementations,
    ],
    /\b(?:call hierarchy|callers|implementations of|type definition)/i,
  ],
  [
    [T.UpdateProjectMemory, T.GetProjectMemory],
    /\b(?:remember|memory|convention)/i,
  ],
  [[T.RenameSymbol], /\brename/i],
  [
    [T.ReadCurrentlyOpenFile, T.ViewDiff, T.ProjectMap],
    /\b(?:open file|this file|overview|architecture)/i,
  ],
  [
    [T.GitChangedFiles, T.InsertLines, T.RunChecks],
    /\b(?:changed files|lint|type-?check|build)/i,
  ],
  [
    [T.DependencyGraph, T.FindReferences],
    /\b(?:depends on|dependenc|imports|references|usages)/i,
  ],
];

const DATABASE =
  /\b(?:databases?|db|sql|postgres(?:ql)?|psql|sqlite|foreign keys?|rows? (?:in|of|from|that)|tables? (?:in|of|from)|quer(?:y|ies) (?:the|my|our)|db_\w+)\b|\.(?:db|sqlite3?)\b/i;
const DATA =
  /\b(?:csv|tsv|jsonl|ndjson|data ?sets?|spreadsheets?|statistics?|median|percentiles?|correlat\w+|outliers?|charts?|plot(?:s|ted)?|histograms?|distribution of|visuali[sz]\w*|graphs? (?:of|for|the)|sortable|(?:in|as|and|with) an? (?:\w+ )?table|benchmark results?|data quality|(?:analy[sz]e|explore|clean|summari[sz]e) (?:the |this |my |our |these )?\w* ?(?:data|numbers|sales|figures|metrics|exports?)|data_\w+)\b/i;
const RESEARCH =
  /\b(?:research|documentation|docs|release notes|changelog|latest version|best practices?|compare|online|on the web|internet|sources?|vulnerabilit\w+|cve|advisor(?:y|ies)|outdated)\b|https?:/i;
const SYSTEM =
  /\b(?:ram|swap|cpu|gpu|vram|disk(?: space)?|out of memory|memory (?:usage|pressure|use)|running slow(?:ly)?|processes|ports?(?: \d+)?|eaddrinuse|docker|containers?|systemd|runtime versions?|(?:which|what) version of (?:node|python|go|java)|my (?:machine|computer|environment)|(?:development|dev) environment)\b/i;
const API =
  /\b(?:openapi|swagger|api (?:schema|contract|spec\w*|description)|endpoints?|http requests?|curl|rest api)\b/i;
const PROJECT =
  /\b(?:how (?:(?:does|do|is|are) )?.{2,60}\b(?:works?|implemented|handled|done|connected)|trace|end to end|routes?|env(?:ironment)? variables?|coverage|untested|architecture|used for|feature)\b/i;
const HISTORY =
  /\b(?:regression|introduc\w+|(?:my|these|the|all|uncommitted|working[- ]tree) changes|review (?:my|the|this)|since when|when (?:was|did)|which commit)\b/i;
const TESTS =
  /\b(?:fail(?:s|ed|ing|ures?)?|flaky|stack ?trace|exception|traceback|intermittent\w*|debug|error)\b/i;
const FILES =
  /\b(?:broken links?|headings?|table of contents|documents?|large(?:st)? files|duplicate files|related files|readme|markdown)\b/i;

/**
 * Tools for a subject of its own. They stand in the list from the first message that is about it, or
 * once `find_capabilities` was asked for it, and stay: a task on code does not pay for them.
 */
const SUBJECTS: [names: string[], wanted: RegExp][] = [
  [[...DATABASE_TOOL_NAMES], DATABASE],
  // what a database returns is worked on with these
  [[...DATA_TOOL_NAMES], new RegExp(`${DATABASE.source}|${DATA.source}`, "i")],
  [[T.Research], RESEARCH],
  [[T.SystemInspect], SYSTEM],
  [[T.ApiInspect, T.ApiRequest], API],
  [[T.ProjectInspect], new RegExp(`${PROJECT.source}|${API.source}`, "i")],
  [[T.GitInspect], HISTORY],
  [[T.TestInspect], TESTS],
  [[T.FileInspect], FILES],
];

/** Whether a message of the user is about something this tool is for. */
export const isAskedFor = (name: string, request: string) =>
  [...SPARE, ...SUBJECTS].some(
    ([names, wanted]) => names.includes(name) && wanted.test(request),
  );

/** Tools that are only in the list when they are wanted. */
export const ON_DEMAND: ReadonlySet<string> = new Set(
  SUBJECTS.flatMap(([names]) => names),
);

export interface ToolBudget<X> {
  tools: X[];
  /** Names of those that were left out. */
  left: string[];
}

/** `keep`: what this conversation has used or asked for; it stays. */
export function toolsThatFit<X extends { function: { name: string } }>(
  tools: X[],
  context: number,
  tokens: (tools: X[]) => number,
  request: string,
  keep: ReadonlySet<string> = new Set(),
): ToolBudget<X> {
  const limit = context * MOST;
  const left = tools
    .map((t) => t.function.name)
    .filter(
      (n) =>
        SUBJECTS.some(([names]) => names.includes(n)) &&
        !keep.has(n) &&
        !isAskedFor(n, request),
    );
  let kept = tools.filter((t) => !left.includes(t.function.name));
  if (tokens(kept) <= limit) return { tools: kept, left };
  for (const [names, wanted] of SPARE) {
    if (wanted.test(request)) continue;
    const go = kept.filter(
      (t) => names.includes(t.function.name) && !keep.has(t.function.name),
    );
    if (go.length === 0) continue;
    kept = kept.filter((t) => !go.includes(t));
    left.push(...go.map((t) => t.function.name));
    if (tokens(kept) <= limit) break;
  }
  return { tools: kept, left };
}
