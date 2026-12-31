/**
 * How the context window of a model is divided up. The values follow from its size and can be set
 * in config.yaml under `contextBudget`. They are starting points that were measured on a 32K
 * profile, not facts about a model: see "Context budget" in the README for how to compare others.
 */

/** Parts that can be switched off one by one, to see what each of them does. */
export const BUDGET_STAGES = [
  /** results are bounded, large files come as an outline */
  "results",
  /** answers to repeated calls say what is really in the request; cycles are recognised */
  "repeats",
  /** the state block has its limit and its archive */
  "state",
  /** old results are taken out in batches */
  "masking",
  /** the older conversation is replaced by the validated state */
  "compaction",
  /** a run without progress has to stop and sum up; compactions that do not help end */
  "watchdog",
  /** what is known about a file outlives its text */
  "reviews",
  /** the commit and the files a task obviously begins with are read before the first step */
  "start",
  /** the state leaves out what the request shows anyway */
  "short",
  /** results that may be on the disk are kept with the task and compared after a restart */
  "keep",
] as const;
export type BudgetStage = (typeof BUDGET_STAGES)[number];

/**
 * The `contextBudget:` block of config.yaml. Sizes in tokens. The triggers are shares (0 to 1) of the
 * room that the conversation has: what is left of the context without the system message, the rules,
 * the tools and the reserve for the answer.
 */
export interface ContextBudgetConfig {
  result?: number;
  wholeFile?: number;
  rangeLines?: number;
  state?: number;
  reserve?: number;
  recentRounds?: number;
  mask?: number;
  compact?: number;
  handoff?: number;
  /** Tokens that taking out old results has to free to be done at all. */
  minReclaim?: number;
  watchdog?: number;
  /**
   * Tokens of thinking for a step while files are still being collected. Off by default. Needs a
   * server that keeps such a limit (llama.cpp).
   */
  readingThought?: number;
  /**
   * Where the state goes: with the last message, in a message of its own after it, or with the system
   * message. By default with the last one until the server's cache shows that its own is better.
   */
  statePlace?: "auto" | "tail" | "message" | "top";
  off?: BudgetStage[];
}

export interface ContextBudget {
  /** One tool result. */
  result: number;
  /** A file up to this size is returned as it is, a larger one as an outline. */
  wholeFile: number;
  /** Lines of one range; `result` is what really limits it. */
  rangeLines: number;
  state: number;
  /** Kept free for the answer and for thinking. */
  reserve: number;
  /** The latest rounds of calls and results stay as they are. */
  recentRounds: number;
  /** Share of the room for the conversation from which old results go, and down to where. */
  mask: number;
  maskTo: number;
  /** Less than this is not worth a change of what the server has processed already. */
  minReclaim: number;
  compact: number;
  handoff: number;
  /** Calls without anything new after which the next request asks for a summing-up. */
  watchdog: number;
  readingThought?: number;
  statePlace: "auto" | "tail" | "message" | "top";
  on(stage: BudgetStage): boolean;
}

const SMALL = 32_768;
const LARGE = 65_536;
const DEFAULT_CONTEXT_LENGTH = 8192;

/** Between the two profiles in proportion, below and above them with limits that make sense. */
function between(context: number, small: number, large: number): number {
  const at = Math.min(1, Math.max(0, (context - SMALL) / (LARGE - SMALL)));
  return small + (large - small) * at;
}

const within = (value: unknown, min: number, max: number, usual: number) =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : usual;

/** At least this share of the context is counted as room, however long the fixed part is. */
const LEAST_ROOM = 0.2;

/**
 * Tokens of a request at which a share of the room is used. `fixed` is what every request begins with
 * and nothing can take out: system message, rules, tools. Measured against the whole context, a long
 * set of rules left so little below the limits that the source just read went out again.
 */
export function limitAt(
  share: number,
  budget: Pick<ContextBudget, "reserve">,
  context: number,
  fixed: number,
): number {
  const room = Math.max(context * LEAST_ROOM, context - budget.reserve - fixed);
  return Math.min(context, fixed + share * room);
}

/** Never more than this share is kept free, however long the answers are. */
const MOST_RESERVE = 0.25;

/**
 * Room for the answer, as long as the answers of this model really are. A model that thinks for 9,000
 * tokens fills a reserve of 8,000 and is cut off in the middle; what is set in config.yaml stays.
 */
export function withReserveFor(
  budget: ContextBudget,
  context: number,
  longestAnswer: number,
  config: ContextBudgetConfig = {},
): ContextBudget {
  if (config.reserve !== undefined || !(longestAnswer > 0)) return budget;
  const wanted = Math.min(
    Math.round(longestAnswer * 1.15),
    Math.round(context * MOST_RESERVE),
  );
  return wanted > budget.reserve ? { ...budget, reserve: wanted } : budget;
}

export function contextBudget(
  contextLength?: number,
  config: ContextBudgetConfig = {},
): ContextBudget {
  const context =
    contextLength && contextLength > 0 ? contextLength : DEFAULT_CONTEXT_LENGTH;
  // a context smaller than the small profile gets the same shares of what there is
  const scale = Math.min(1, context / SMALL);
  const tokens = (small: number, large: number, least: number) =>
    Math.round(Math.max(least, between(context, small, large) * scale));
  const result = Math.round(
    within(config.result, 300, context / 2, tokens(3000, 6000, 800)),
  );
  const mask = within(config.mask, 0.2, 0.95, 0.75);
  const compact = within(config.compact, mask, 0.97, Math.max(mask, 0.9));
  const off = new Set(config.off ?? []);
  return {
    result,
    wholeFile: Math.round(
      within(config.wholeFile, 200, context / 2, Math.min(result, 6000)),
    ),
    rangeLines: Math.round(
      within(config.rangeLines, 20, 2000, between(context, 150, 300)),
    ),
    state: Math.round(
      within(config.state, 200, context / 8, tokens(1000, 1500, 500)),
    ),
    reserve: Math.round(
      within(config.reserve, 500, context / 2, tokens(5000, 8000, 1000)),
    ),
    recentRounds: Math.round(
      within(config.recentRounds, 1, 20, between(context, 4, 6)),
    ),
    mask,
    maskTo: mask * 0.6,
    minReclaim: Math.round(
      within(config.minReclaim, 0, context / 2, context * 0.07),
    ),
    compact,
    handoff: within(config.handoff, compact, 1, 1),
    watchdog: Math.round(within(config.watchdog, 2, 50, 6)),
    readingThought:
      config.readingThought === undefined
        ? undefined
        : Math.round(within(config.readingThought, 0, 100_000, 0)),
    statePlace: config.statePlace ?? "auto",
    on: (stage) => !off.has(stage),
  };
}
