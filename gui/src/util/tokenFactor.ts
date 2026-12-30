import { calibrate } from "core/util/tokenEstimate";

/**
 * How far the counts of the extension are off for the model in use, learned from what its server
 * counts for whole requests. Two things differ: the chat template adds text of its own (Qwen's
 * writes the tools out anew, 2700 tokens more than the extension counts for them), which is the same
 * amount in every request; and the text itself makes a little more or fewer tokens than estimated,
 * which shows in what one request has more than the one before.
 *
 * It starts without a correction and is not kept over a restart; a server that reports no usage
 * leaves it there.
 */
interface Correction {
  /** Factor for the estimate that results are cut by. */
  text: number;
  /** Tokens the server counted more than the extension for the last request. */
  more: number;
  last?: { estimated: number; tokens: number };
}
const byModel = new Map<string, Correction>();
let current = "";

const now = (): Correction => byModel.get(current) ?? { text: 1, more: 0 };

export const tokenFactor = () => now().text;

/** What the server will count for a request of this size, as far as the last one tells. */
export function requestTokens(counted: number): number {
  const { more } = now();
  // a number that far off belongs to something else
  return Math.round(
    Math.min(counted * 1.8, Math.max(counted * 0.6, counted + more)),
  );
}

/** Tokens the server counts more (or less) than the extension, the same in every request. */
export const extraTokens = () => now().more;

export function useTokenFactorOf(model: string) {
  current = model;
}

/** What was estimated and counted for a request, and what the server says it was. */
export function serverCounted(
  request: { estimated: number; counted: number },
  tokens: number,
) {
  const { text, last } = now();
  const { estimated, counted } = request;
  const grown = last ? estimated - last.estimated : 0;
  byModel.set(current, {
    text:
      last && grown > 500 ? calibrate(text, grown, tokens - last.tokens) : text,
    more: counted > 0 ? tokens - counted : now().more,
    last: { estimated, tokens },
  });
}

/** For tests. */
export const forgetTokenFactors = () => byModel.clear();
