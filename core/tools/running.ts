import { AsyncLocalStorage } from "node:async_hooks";

import { coreStats } from "../util/coreStats";
import { ContinueError, ContinueErrorReason } from "../util/errors";
import { BuiltInToolNames as T } from "./builtIn";
import { noteFacts } from "./callFacts";

/**
 * The calls of built-in tools that run now. What a tool starts below it (a search, a Git process, a
 * walk through the index) finds the signal of its call here, without every function in between having
 * to hand it on. The user's Stop and the end of the time reach all of it that way.
 */
interface Running {
  signal: AbortSignal;
  toolCallId?: string;
}
const store = new AsyncLocalStorage<Running>();
interface Call {
  abort: AbortController;
  stoppedAt?: number;
}
const calls = new Map<string, Call>();

/** Of the call that this code runs for; none outside of a call. */
export const callSignal = (): AbortSignal | undefined =>
  store.getStore()?.signal;

/** For loops over many files: ends the work of a call that nobody waits for any more. */
export function throwIfStopped(): void {
  const s = callSignal();
  if (s?.aborted) throw s.reason;
}

export function cancelCall(toolCallId: string): boolean {
  const c = calls.get(toolCallId);
  if (!c) return false;
  c.stoppedAt = performance.now();
  c.abort.abort(
    new ContinueError(ContinueErrorReason.Cancelled, "Cancelled by the user."),
  );
  return true;
}

const MINUTE = 60_000;
/**
 * The longest a call may take. These have limits of their own, which say more about what was too slow:
 * processes, databases, data, the web, and what waits for the user.
 */
const OWN_LIMIT = new Set<string>([
  T.RunTerminalCommand,
  T.RunTests,
  T.RunChecks,
  T.RunWorkflow,
  T.RunReadScript,
  T.AskUser,
  T.WebSearch,
  T.FetchUrl,
  T.FetchUrlContent,
  T.Research,
  T.ApiRequest,
  T.DbConnect,
  T.DbInspect,
  T.DbQuery,
  T.DbWrite,
  T.DbProject,
  T.DbSchematic,
  T.DbUseConfig,
  T.DataInspect,
  T.DataQuery,
  T.DataAnalyze,
  T.DataChart,
  T.DataTable,
  T.DataExport,
]);
export const LIMIT_MS = 2 * MINUTE;
export const hasOwnLimit = (tool: string) => OWN_LIMIT.has(tool);

/** Runs one call: it ends when it is done, when the user stops it, or when it takes too long. */
export async function runBounded<R>(
  tool: string,
  toolCallId: string | undefined,
  job: () => Promise<R>,
  limitMs = OWN_LIMIT.has(tool) ? undefined : LIMIT_MS,
): Promise<R> {
  const abort = new AbortController();
  const call: Call = { abort };
  if (toolCallId) calls.set(toolCallId, call);
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (limitMs)
    timer = setTimeout(() => {
      noteFacts(toolCallId, { timedOut: true });
      abort.abort(
        new ContinueError(
          ContinueErrorReason.TimedOut,
          `${tool} was ended after ${Math.round(limitMs / 1000)} seconds without a result. Ask for less at once: one folder, a narrower pattern, a smaller range.`,
        ),
      );
    }, limitMs);
  const ended = new Promise<never>((_, reject) =>
    abort.signal.addEventListener("abort", () => reject(abort.signal.reason), {
      once: true,
    }),
  );
  // nobody may be waiting for it by then
  ended.catch(() => {});
  try {
    const running = store.run({ signal: abort.signal, toolCallId }, job);
    // those with limits of their own end by themselves when they are stopped, and say how far they got
    return await (limitMs ? Promise.race([running, ended]) : running);
  } finally {
    clearTimeout(timer);
    if (toolCallId && calls.get(toolCallId) === call) calls.delete(toolCallId);
    if (call.stoppedAt !== undefined)
      coreStats.stopped(performance.now() - call.stoppedAt);
  }
}

/**
 * For work that several calls wait for (the index of the project): it does not end with the call that
 * happened to start it.
 */
export const forAll = <R>(job: () => Promise<R>): Promise<R> => store.exit(job);

/** Ends a process with its call. Returns what takes the listener away again. */
export function endWithCall(kill: () => void): () => void {
  const s = callSignal();
  if (!s) return () => {};
  if (s.aborted) {
    kill();
    return () => {};
  }
  s.addEventListener("abort", kill, { once: true });
  return () => s.removeEventListener("abort", kill);
}
