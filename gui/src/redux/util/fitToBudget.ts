import { ContextBudget, limitAt } from "core/util/contextBudget";
import { KEEP_RECENT_ASSISTANT_STEPS } from "../../util/autoCompaction";
import type { CondenseLimits } from "./condense";

/**
 * Brings a request within its budget before it is sent, the cheapest way first:
 *
 *   from `mask`      old results that can be had back are replaced by their stubs, in one go (only for
 *                    conversations without a task)
 *   from `compact`   the older conversation is replaced by what is recorded of the task, with the
 *                    parts of the source it is about
 *   from `handoff`   only the last round is kept: a fresh start from the recorded state
 *
 * The shares are of the room for the conversation, see `limitAt`; what is left above it is for the
 * answer.
 * It runs between two steps of the model, when every call has its result.
 */
interface Fit<P> {
  budget: ContextBudget;
  contextLength: number;
  /** Tokens of the system message, the rules and the tools. */
  fixed: number;
  prepared: P;
  prepare(): Promise<P>;
  /** The task is recorded, so its conversation can be replaced without a model. */
  recorded: boolean;
  /** undefined: the request could not be built. */
  tokens(p: P): { needed: number; pruned: boolean } | undefined;
  makeRoom(wanted: number, needed: number, limits: CondenseLimits): boolean;
  compact(keepSteps: number): Promise<boolean>;
  plan(): "usual" | "handoff" | "stop";
  /**
   * A part of the task has ended and all of it is recorded; said once for each. "task": it was one of
   * several separate ones, so nothing of its conversation is needed for the next.
   */
  boundary?(): Promise<"part" | "task" | undefined>;
  stopped(): boolean;
}

/** Of the size at which it is replaced anyway. */
const AT_BOUNDARY = 0.5;
/** Tokens of conversation; below this a new beginning costs more than it takes away. */
const AFTER_TASK = 6_000;

export async function fitToBudget<P>(f: Fit<P>): Promise<P | undefined> {
  const { budget, contextLength } = f;
  let { prepared } = f;
  const at = (share: number) => limitAt(share, budget, contextLength, f.fixed);
  const handoff = at(budget.handoff);
  const compact = at(budget.compact);
  const mask = at(budget.mask);
  const maskTo = at(budget.maskTo);
  const size = () => f.tokens(prepared);
  const again = async () => {
    prepared = await f.prepare();
    return !f.stopped();
  };

  let now = size();
  // Between two parts of a task nothing of the old conversation is needed that is not in the record.
  // For a short one it would only cost the cache of the server.
  const ended = await f.boundary?.();
  if (
    ended &&
    now &&
    now.needed >=
      (ended === "task"
        ? Math.min(compact * AT_BOUNDARY, f.fixed + AFTER_TASK)
        : compact * AT_BOUNDARY) &&
    (await f.compact(1))
  ) {
    if (!(await again())) return undefined;
    now = size();
  }
  // Where the older conversation can be replaced by a record that has every file once, nothing is
  // shortened before that: the record frees more and loses less.
  const first = f.recorded ? compact : mask;
  if (!now || (now.needed < first && !now.pruned)) return prepared;
  if (
    !f.recorded &&
    f.makeRoom(now.needed - maskTo, now.needed - compact, {
      protect: budget.recentRounds,
      minimum: budget.minReclaim,
    })
  ) {
    if (!(await again())) return undefined;
    now = size();
  }
  const over = (limit: number) => !!now && (now.needed >= limit || now.pruned);
  if (!over(compact)) return prepared;

  // One record of all that was read, with the parts the task is about, instead of cutting what is
  // left of the results shorter and shorter: that ends in reading them again, one after the other.
  const plan = f.plan();
  if (plan === "stop") return prepared;
  if (await f.compact(plan === "handoff" ? 1 : KEEP_RECENT_ASSISTANT_STEPS)) {
    if (!(await again())) return undefined;
    now = size();
  } else if (
    // too early for that: a few long results
    f.makeRoom(now!.needed - maskTo, now!.needed - mask, { protect: 1 })
  ) {
    if (!(await again())) return undefined;
    now = size();
  }
  if (!over(handoff)) return prepared;

  // last: the recorded state, and the last round as far as it fits
  if (plan !== "handoff" && (await f.compact(1))) {
    if (!(await again())) return undefined;
    now = size();
  }
  if (
    over(handoff) &&
    f.makeRoom(now!.needed - maskTo, now!.needed - handoff, { protect: 0 })
  )
    if (!(await again())) return undefined;
  return prepared;
}
