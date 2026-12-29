/**
 * Tells repetition from work, from what was executed and what it returned. It knows nothing of
 * what the model says or means to do.
 */

export interface OpTrace {
  /** operationKey: the same question whatever its wording. */
  key: string;
  outcome: "ran" | "reused" | "blocked" | "failed";
  /** It returned something not known before, or changed or verified something. */
  progress: boolean;
  /** Failure text, to tell the same failure from a different one. */
  error?: string;
  /** The tool call it was. */
  callId?: string;
  /** Short text for the model: what was asked and what came of it. */
  summary: string;
  /** State of the workspace when it failed; the same call may work once that is different. */
  world?: string;
}

export interface LoopFinding {
  kind: "cycle" | "no-progress" | "repeated-failure";
  /** The distinct operations involved, oldest first. */
  ops: OpTrace[];
  length: number;
}

const MAX_PERIOD = 4;
export const NO_PROGRESS_LIMIT = 4;
/** So many calls in a row without anything new: the turn ends with what is known. */
export const GIVE_UP_LIMIT = 9;
export const FAILURE_LIMIT = 2;

const distinct = (ops: OpTrace[]) => [
  ...new Map(ops.map((o) => [o.key, o])).values(),
];

/** Operations since the last one that achieved something. */
export function idleTail(ops: OpTrace[]): OpTrace[] {
  let i = ops.length;
  while (i > 0 && !ops[i - 1].progress) i--;
  return ops.slice(i);
}

export function detectLoop(ops: OpTrace[]): LoopFinding | undefined {
  // A, B, A, B: the second round brought nothing new
  for (let p = 2; p <= MAX_PERIOD; p++) {
    if (ops.length < p * 2) break;
    const second = ops.slice(-p);
    const first = ops.slice(-2 * p, -p);
    if (new Set(second.map((o) => o.key)).size < 2) continue;
    if (second.every((o, i) => o.key === first[i].key && !o.progress)) {
      return { kind: "cycle", ops: distinct(second), length: p * 2 };
    }
  }
  const idle = idleTail(ops);
  if (idle.length >= NO_PROGRESS_LIMIT)
    return { kind: "no-progress", ops: distinct(idle), length: idle.length };
  const failed = ops.slice(-FAILURE_LIMIT);
  if (
    failed.length === FAILURE_LIMIT &&
    !isTransientFailure(failed[0].error) &&
    failed.every(
      (o) =>
        o.outcome === "failed" &&
        o.key === failed[0].key &&
        o.error === failed[0].error,
    )
  ) {
    return {
      kind: "repeated-failure",
      ops: [failed[0]],
      length: FAILURE_LIMIT,
    };
  }
  return undefined;
}

/**
 * The words a search is about, whatever their order and however the pattern puts them together:
 * `output answer`, `answer.*output` and `(answer|output)` ask about the same thing.
 */
export function searchTerms(pattern: string): string {
  const words = pattern
    .replace(/\\[bBsSwWdD]/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 1 || /\d/.test(w));
  return [...new Set(words)].sort().join(" ");
}

/** Failures that say nothing about the call itself: the same call may well work next time. */
export function isTransientFailure(message: string | undefined): boolean {
  // "check the path and try again" is not one: the path has to be a different one
  return /timed? ?out|timeout|ECONN|EAI_AGAIN|EBUSY|ENETUNREACH|temporar|try again (?:later|in |shortly|soon)|not ready|unavailable|\b(?:http|status|code|error)\b\D{0,12}\b(?:429|50[234])\b/i.test(
    message ?? "",
  );
}

/**
 * How often this call failed in the same way since anything was achieved: what makes another
 * attempt pointless. Transient failures get one attempt more.
 */
export function failuresOf(ops: OpTrace[], key: string): number {
  const same = idleTail(ops).filter(
    (o) => o.key === key && o.outcome === "failed",
  );
  const last = same[same.length - 1];
  if (!last) return 0;
  const n = same.filter((o) => o.error === last.error).length;
  return isTransientFailure(last.error) ? n - 1 : n;
}
