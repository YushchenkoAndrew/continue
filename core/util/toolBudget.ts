import { BuiltInToolNames as T } from "../tools/builtIn";

/**
 * The list of tools stands in every request. With all of them it takes about 8,000 tokens, which is
 * nothing to speak of in 64K and half of everything in 16K. Where it would take more than a third,
 * the tools go that another one can stand in for, in this order, until it fits. Tools of the user and
 * of MCP servers stay: they were added on purpose. The list is the same for a whole conversation;
 * it only gets longer, when a message of the user is about one that is missing.
 */
const MOST = 1 / 3;

/** First to go first, with the words that say that it is wanted after all. */
const SPARE: [names: string[], wanted: RegExp][] = [
  [
    [T.FindCapabilities, T.DraftCapability, T.ChangeCapability, T.RunWorkflow],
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

/** Whether a message of the user is about something this tool is for. */
export const isAskedFor = (name: string, request: string) =>
  SPARE.some(([names, wanted]) => names.includes(name) && wanted.test(request));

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
  let kept = tools;
  if (tokens(tools) <= limit) return { tools, left: [] };
  const left: string[] = [];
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
