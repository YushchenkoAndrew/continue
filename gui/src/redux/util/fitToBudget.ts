import type { ContextBudget } from "core/util/contextBudget";
import { KEEP_RECENT_ASSISTANT_STEPS } from "../../util/autoCompaction";
import type { CondenseLimits } from "./condense";

/**
 * Brings a request within its budget before it is sent, the cheapest way first:
 *
 *   from `mask`      old results that can be had back are replaced by their stubs, in one go
 *   from `compact`   if that was not enough: all but the last round, then the older conversation is
 *                    replaced by what is recorded of the task
 *   from `handoff`   only the last round is kept: a fresh start from the recorded state
 *
 * The shares are of the whole context, so what is left above `handoff` is the room for the answer.
 * It runs between two steps of the model, when every call has its result.
 */
interface Fit<P> {
  budget: ContextBudget;
  contextLength: number;
  prepared: P;
  prepare(): Promise<P>;
  /** undefined: the request could not be built. */
  tokens(p: P): { needed: number; pruned: boolean } | undefined;
  makeRoom(wanted: number, needed: number, limits: CondenseLimits): boolean;
  compact(keepSteps: number): Promise<boolean>;
  plan(): "usual" | "handoff" | "stop";
  stopped(): boolean;
}

export async function fitToBudget<P>(f: Fit<P>): Promise<P | undefined> {
  const { budget, contextLength } = f;
  let { prepared } = f;
  // the room for the answer is not used up, whatever the shares say
  const most = Math.min(
    budget.handoff,
    Math.max(0.3, 1 - budget.reserve / contextLength),
  );
  const handoff = most * contextLength;
  const compact = Math.min(budget.compact, most) * contextLength;
  const mask = Math.min(budget.mask, most) * contextLength;
  const maskTo = Math.min(budget.maskTo, budget.mask) * contextLength;
  const size = () => f.tokens(prepared);
  const again = async () => {
    prepared = await f.prepare();
    return !f.stopped();
  };

  let now = size();
  if (!now || (now.needed < mask && !now.pruned)) return prepared;
  if (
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

  if (f.makeRoom(now!.needed - maskTo, now!.needed - compact, { protect: 1 })) {
    if (!(await again())) return undefined;
    now = size();
  }
  // just below the limit it would start over with the next result, a little at a time, and every
  // time the server would have to process the conversation again
  if (!over(mask)) return prepared;

  const plan = f.plan();
  if (plan === "stop") return prepared;
  if (await f.compact(plan === "handoff" ? 1 : KEEP_RECENT_ASSISTANT_STEPS)) {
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
