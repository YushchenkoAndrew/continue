import { countTokens } from "../../llm/countTokens";

/**
 * Stage timings of one autocomplete request: numbers only, never code or prompt text.
 *
 *   received ──► debounce ──► parse ──► context ──► prompt ──► cache ──► model ──► postprocess ──► returned
 *                 debounceMs   parseMs   contextMs   promptMs   cacheMs  ttftMs/    postMs        returnedMs
 *                                                                         modelMs
 *
 * `tokenizeMs` is the time spent inside the tokenizer during the request (it is part of
 * parseMs/contextMs/promptMs, not an extra stage). `overheadMs` is everything that is not the
 * model: totalMs - modelMs. They are measured with performance.now() around existing calls.
 */
export interface CompletionTimings {
  /** Time between the editor event and the core provider starting (extension side), when known. */
  extensionPreMs?: number;
  /** Model/config lookup before the debounce. */
  setupMs?: number;
  debounceMs?: number;
  /** File read, parse and prefix/suffix pruning. */
  parseMs?: number;
  /** Gathering snippets from all sources (each on its own budget). */
  contextMs?: number;
  /** Snippet selection, template and the final token-limit check. */
  promptMs?: number;
  /** Time spent in the tokenizer during this request (included in the stages above). */
  tokenizeMs: number;
  cacheMs?: number;
  /** Model request submitted until the first chunk arrived (undefined on a cache hit). */
  ttftMs?: number;
  /** Model request submitted until the filtered stream ended. */
  modelMs?: number;
  postMs?: number;
  /** Core provider entry until the outcome was ready. */
  totalMs: number;
  /** totalMs - modelMs: what the extension itself spent. */
  overheadMs: number;
  /** Editor event until the extension handed the suggestion to VS Code (set by the extension). */
  returnedMs?: number;
  cacheHit: boolean;
  snippetCount?: number;
  strategy?: string;
}

// ---- tokenizer time ---------------------------------------------------------------------

let tokenizeAccumulator = 0;

/** countTokens, with the time spent added to the current request's tokenizer total. */
export function countTokensTimed(
  content: Parameters<typeof countTokens>[0],
  modelName?: string,
): number {
  const start = performance.now();
  const n = countTokens(content, modelName);
  tokenizeAccumulator += performance.now() - start;
  return n;
}

export function resetTokenizeMs() {
  tokenizeAccumulator = 0;
}

export function readTokenizeMs(): number {
  return tokenizeAccumulator;
}

// ---- per request marks ------------------------------------------------------------------

export class RequestTimings {
  private t0 = performance.now();
  private last = this.t0;
  readonly stages: Partial<CompletionTimings> = {};
  private submittedAt: number | undefined;
  private firstChunkAt: number | undefined;

  constructor() {
    resetTokenizeMs();
  }

  /** Milliseconds since the previous lap (or since the start). */
  lap(): number {
    const now = performance.now();
    const d = now - this.last;
    this.last = now;
    return round(d);
  }

  submitted() {
    this.submittedAt = performance.now();
  }

  firstChunk() {
    if (this.firstChunkAt === undefined) {
      this.firstChunkAt = performance.now();
    }
  }

  finish(extra: {
    cacheHit: boolean;
    snippetCount?: number;
    strategy?: string;
    postMs?: number;
    modelEndedAt?: number;
  }): CompletionTimings {
    const end = performance.now();
    const total = end - this.t0;
    const model =
      this.submittedAt !== undefined
        ? (extra.modelEndedAt ?? end) - this.submittedAt
        : undefined;
    return {
      ...this.stages,
      tokenizeMs: round(readTokenizeMs()),
      ttftMs:
        this.submittedAt !== undefined && this.firstChunkAt !== undefined
          ? round(this.firstChunkAt - this.submittedAt)
          : undefined,
      modelMs: model !== undefined ? round(model) : undefined,
      postMs: extra.postMs !== undefined ? round(extra.postMs) : undefined,
      totalMs: round(total),
      overheadMs: round(total - (model ?? 0)),
      cacheHit: extra.cacheHit,
      snippetCount: extra.snippetCount,
      strategy: extra.strategy,
    } as CompletionTimings;
  }

  /** performance.now() for callers that need to mark the end of the model stream. */
  now(): number {
    return performance.now();
  }
}

function round(n: number): number {
  return Math.round(n * 10) / 10;
}

// ---- compact summary --------------------------------------------------------------------

const WINDOW = 50;
const REPORT_EVERY = 25;
const recent: CompletionTimings[] = [];
let sinceReport = 0;

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

function span(values: (number | undefined)[]): string {
  const v = values.filter((x): x is number => typeof x === "number");
  if (v.length === 0) return "-";
  return `${Math.round(percentile(v, 0.5))}/${Math.round(percentile(v, 0.9))}`;
}

/** One line per REPORT_EVERY completed requests: p50/p90 of each stage over the last WINDOW. */
export function summarizeTimings(list: CompletionTimings[]): string {
  const hits = list.filter((t) => t.cacheHit).length;
  return (
    `[autocomplete] last ${list.length} (cache hits ${hits}) p50/p90 ms: ` +
    `total ${span(list.map((t) => t.totalMs))}, ` +
    `model ${span(list.map((t) => t.modelMs))} (first token ${span(list.map((t) => t.ttftMs))}), ` +
    `extension ${span(list.map((t) => t.overheadMs))}, ` +
    `debounce ${span(list.map((t) => t.debounceMs))}, ` +
    `parse ${span(list.map((t) => t.parseMs))}, ` +
    `context ${span(list.map((t) => t.contextMs))}, ` +
    `prompt ${span(list.map((t) => t.promptMs))}, ` +
    `tokenizer ${span(list.map((t) => t.tokenizeMs))}, ` +
    `cache ${span(list.map((t) => t.cacheMs))}, ` +
    `post ${span(list.map((t) => t.postMs))}`
  );
}

export function recordTimings(t: CompletionTimings) {
  recent.push(t);
  if (recent.length > WINDOW) recent.shift();
  sinceReport++;
  if (sinceReport >= REPORT_EVERY) {
    sinceReport = 0;
    console.debug(summarizeTimings(recent));
  }
}
