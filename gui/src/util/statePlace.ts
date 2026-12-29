/**
 * Where the task state goes that ends every request of the agent.
 *
 * Usually it is part of the last tool result. A model with a recurrent part (Qwen3.5, Qwen4) cannot
 * be taken back to any position of the prompt, only to one that llama.cpp made a checkpoint of. It
 * makes one a few hundred tokens before the end of a prompt, which is behind the beginning of a
 * longer state, and one where a user message begins. So with the state in the tool result every
 * request goes back to the last real message of the user, and the wait grows with every step. In a
 * message of its own the state begins at a checkpoint, and only what is new is processed.
 *
 * Not every chat template takes a user message after a tool result, so it is changed only when the
 * server's own counts show that the cache stands still and its template is known to take it (see
 * core/llm/noteTemplate.ts), and changed back if it does not help.
 */
export type StatePlace = "tail" | "message";

/** Less than this is not worth a change. */
const WORTH = 1500;

interface Report {
  tokens: number;
  cached: number | undefined;
  /** Tokens of the state that ended the request, and whether it was a message of its own. */
  state: number;
  apart: boolean;
}
interface Seen {
  place: StatePlace;
  /** Nothing more to find out about this model. */
  settled: boolean;
  last?: Report & { cached: number };
}
const byModel = new Map<string, Seen>();

const of = (model: string): Seen => {
  let seen = byModel.get(model);
  if (!seen) byModel.set(model, (seen = { place: "tail", settled: false }));
  return seen;
};

export const statePlaceOf = (model: string): StatePlace => of(model).place;

/**
 * Tells what the server took from its cache for a request. `takes` is asked once, when the cache
 * stands still with the state in the tool result.
 */
export async function cacheReported(
  model: string,
  request: Report,
  takes: () => Promise<boolean>,
): Promise<void> {
  const seen = of(model);
  const { tokens, cached, apart } = request;
  if (seen.settled || cached === undefined || !(tokens > 0)) return;
  const last = seen.last;
  seen.last = { ...request, cached };
  // the same position twice, although the request before had processed far more that did not change;
  // the first request after a change still finds the old position and says nothing
  const still =
    !!last &&
    last.apart === apart &&
    tokens > last.tokens &&
    Math.abs(cached - last.cached) <= 8 &&
    last.tokens - last.state - cached > WORTH;
  if (!still) return;

  if (apart !== (seen.place === "message")) return;
  if (apart) {
    // it was something else
    byModel.set(model, { place: "tail", settled: true });
    return;
  }
  seen.settled = true; // not twice at the same time
  const place = (await takes().catch(() => false)) ? "message" : "tail";
  byModel.set(model, { place, settled: place === "tail" });
}

/** The server did not take a request with the state in a message of its own. */
export function stateMessageRefused(model: string) {
  byModel.set(model, { place: "tail", settled: true });
}

/** For tests. */
export const forgetStatePlaces = () => byModel.clear();
