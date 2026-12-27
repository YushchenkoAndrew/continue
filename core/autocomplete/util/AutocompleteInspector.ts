import { onServerTimings, ServerTimings } from "../../llm/serverTimings";

import type { CompletionTimings } from "./AutocompleteTimings";
import type { CacheStats } from "./AutocompleteLruCache";

/**
 * Explains what happened to each autocomplete request, without recording anything the user typed:
 * no source code, no prompt, no completion text, no file paths. Only reasons, counts, sizes and
 * durations.
 *
 * Counters are always kept (a handful of integers). The per-request entries are only kept while
 * the inspector is enabled (off by default), in a ring buffer of the last MAX_ENTRIES requests.
 *
 * "Returned to the editor" is what the extension knows: it handed the suggestion to VS Code.
 * Whether VS Code then drew it is not observable from an inline completion provider, so it is
 * never reported as "shown"; the report says what was and was not observed instead.
 */

export type TriggerReason =
  "typing" | "manual" | "rewrite" | "suggest-widget" | "unknown";

export type RequestOutcome =
  | "returned"
  | "cache-hit"
  | "no-completion"
  | "discarded"
  | "cancelled"
  | "stale"
  | "debounced"
  | "prefiltered"
  | "no-model"
  | "error";

export type SourceStatus =
  "included" | "empty" | "timeout" | "error" | "skipped";

export interface SourceReport {
  name: string;
  status: SourceStatus;
  /** Number of snippets, when included. */
  count?: number;
  /** Why it was skipped (profile, mid-line completion, option off). */
  reason?: string;
}

export interface InspectorEntry {
  id: string;
  at: number;
  trigger: TriggerReason;
  outcome: RequestOutcome;
  /** Why the request ended the way it did (a short fixed phrase, never user text). */
  reason?: string;
  cacheHit: boolean;
  strategy?: string;
  profile?: string;
  promptFormat?: string;
  /** Characters of prompt / 3.5; an estimate, not the model's tokenizer. */
  promptTokensEstimate?: number;
  sources: SourceReport[];
  stages?: Partial<CompletionTimings>;
  completionChars?: number;
  completionLines?: number;
  cleanedUp?: string[];
  /** The extension handed a suggestion to VS Code. */
  returnedToEditor?: boolean;
  /** "accepted" is observed; "none-observed" means no accept arrived within the wait. */
  editorFeedback?: "accepted" | "none-observed";
  staleReason?: string;
}

export interface InspectorCounters {
  requests: number;
  cacheHits: number;
  debounced: number;
  cancelled: number;
  staleRejected: number;
  noCompletion: number;
  discarded: number;
  errors: number;
  returned: number;
  accepted: number;
  /** No accept within the wait. This is not the same as "rejected": the user may never have seen it. */
  noAcceptObserved: number;
}

const MAX_ENTRIES = 200;
const MAX_SAMPLES = 500;

interface ModelSample {
  tokensPerSecond?: number;
  cachedTokens?: number;
  promptTokens?: number;
}

/** Numbers only; nothing here can contain what was typed or suggested. */
export interface AutocompleteSummary {
  requests: number;
  /** handed to VS Code; whether it was drawn is not observable */
  suggestions: number;
  accepted: number;
  acceptancePercent?: number;
  latencyMedianMs?: number;
  latencyP95Ms?: number;
  cacheHitPercent?: number;
  cancelled: number;
  debounced: number;
  /** from llama.cpp's timings, for requests that ran to the end (or report per token) */
  tokensPerSecond?: number;
  /** share of prompt tokens the server took from its cache */
  promptReusePercent?: number;
}

const percentile = (values: number[], p: number): number | undefined => {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const at = Math.max(0, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.min(at, sorted.length - 1)];
};

const percent = (part: number, whole: number) =>
  whole > 0 ? Math.round((1000 * part) / whole) / 10 : undefined;

const emptyCounters = (): InspectorCounters => ({
  requests: 0,
  cacheHits: 0,
  debounced: 0,
  cancelled: 0,
  staleRejected: 0,
  noCompletion: 0,
  discarded: 0,
  errors: 0,
  returned: 0,
  accepted: 0,
  noAcceptObserved: 0,
});

export class RequestTrace {
  readonly entry: InspectorEntry;
  private finished = false;

  constructor(
    private readonly inspector: AutocompleteInspector,
    id: string,
    trigger: TriggerReason,
  ) {
    this.entry = {
      id: id.slice(0, 8),
      at: Date.now(),
      trigger,
      outcome: "cancelled",
      cacheHit: false,
      sources: [],
    };
  }

  source(report: SourceReport) {
    this.entry.sources.push(report);
  }

  set(fields: Partial<InspectorEntry>) {
    Object.assign(this.entry, fields);
  }

  finish(outcome: RequestOutcome, reason?: string) {
    if (this.finished) return;
    this.finished = true;
    this.entry.outcome = outcome;
    if (reason) this.entry.reason = reason;
    this.inspector.record(this.entry);
  }
}

export class AutocompleteInspector {
  private static shared?: AutocompleteInspector;
  static get(): AutocompleteInspector {
    return (this.shared ??= new AutocompleteInspector());
  }

  enabled = false;
  readonly counters: InspectorCounters = emptyCounters();
  private entries: InspectorEntry[] = [];
  private byId = new Map<string, InspectorEntry>();
  private latencies: number[] = [];
  private samples: ModelSample[] = [];
  private requestSamples = new WeakMap<AbortSignal, ModelSample | null>();
  private listening = false;

  /**
   * Marks `signal` as belonging to an autocomplete request, so the server's timings for it are
   * counted here and those of chat requests to the same server are not.
   */
  ownRequest(signal: AbortSignal) {
    this.requestSamples.set(signal, null);
    if (!this.listening) {
      this.listening = true;
      onServerTimings((t) => this.recordServerTimings(t));
    }
  }

  private recordServerTimings(t: ServerTimings) {
    if (!t.signal || !this.requestSamples.has(t.signal)) return;
    let sample = this.requestSamples.get(t.signal);
    if (!sample) {
      sample = {};
      this.requestSamples.set(t.signal, sample);
      this.samples.push(sample);
      if (this.samples.length > MAX_SAMPLES) this.samples.shift();
    }
    // later reports for the same request replace earlier ones
    sample.tokensPerSecond = t.tokensPerSecond;
    sample.cachedTokens = t.cachedTokens;
    sample.promptTokens = t.promptTokens;
  }

  /** How long a request that produced a suggestion took, start to hand-over. */
  recordLatency(totalMs: number) {
    this.latencies.push(totalMs);
    if (this.latencies.length > MAX_SAMPLES) this.latencies.shift();
  }

  summary(): AutocompleteSummary {
    const c = this.counters;
    const speeds = this.samples.flatMap((s) =>
      s.tokensPerSecond ? [s.tokensPerSecond] : [],
    );
    const cached = this.samples.reduce((n, s) => n + (s.cachedTokens ?? 0), 0);
    const processed = this.samples.reduce(
      (n, s) => n + (s.promptTokens ?? 0),
      0,
    );
    const median = percentile(this.latencies, 50);
    const p95 = percentile(this.latencies, 95);
    const speed = percentile(speeds, 50);
    return {
      requests: c.requests,
      suggestions: c.returned,
      accepted: c.accepted,
      acceptancePercent: percent(c.accepted, c.returned),
      latencyMedianMs: median === undefined ? undefined : Math.round(median),
      latencyP95Ms: p95 === undefined ? undefined : Math.round(p95),
      // of the requests that got as far as a cache lookup and an answer
      cacheHitPercent: percent(
        c.cacheHits,
        c.requests - c.debounced - c.cancelled,
      ),
      cancelled: c.cancelled,
      debounced: c.debounced,
      tokensPerSecond:
        speed === undefined ? undefined : Math.round(speed * 10) / 10,
      promptReusePercent: percent(cached, cached + processed),
    };
  }

  begin(id: string, trigger: TriggerReason = "unknown"): RequestTrace {
    this.counters.requests++;
    return new RequestTrace(this, id, trigger);
  }

  record(entry: InspectorEntry) {
    const c = this.counters;
    switch (entry.outcome) {
      case "cache-hit":
        c.cacheHits++;
        break;
      case "debounced":
        c.debounced++;
        break;
      case "cancelled":
        c.cancelled++;
        break;
      case "stale":
        c.staleRejected++;
        break;
      case "no-completion":
        c.noCompletion++;
        break;
      case "discarded":
        c.discarded++;
        break;
      case "error":
        c.errors++;
        break;
    }
    if (!this.enabled) return;
    this.entries.push(entry);
    this.byId.set(entry.id, entry);
    if (this.entries.length > MAX_ENTRIES) {
      const old = this.entries.shift()!;
      this.byId.delete(old.id);
    }
  }

  /** The extension handed the suggestion of this request to VS Code. */
  markReturnedToEditor(id: string) {
    this.counters.returned++;
    const e = this.byId.get(id.slice(0, 8));
    if (e) e.returnedToEditor = true;
  }

  /** The suggestion was produced but not handed to VS Code because the editor had moved on. */
  markStale(id: string, reason: string) {
    this.counters.staleRejected++;
    const e = this.byId.get(id.slice(0, 8));
    if (e) {
      e.outcome = "stale";
      e.staleReason = reason;
      e.returnedToEditor = false;
    }
  }

  markAccepted(id: string) {
    this.counters.accepted++;
    const e = this.byId.get(id.slice(0, 8));
    if (e) e.editorFeedback = "accepted";
  }

  markNoAcceptObserved(id: string) {
    this.counters.noAcceptObserved++;
    const e = this.byId.get(id.slice(0, 8));
    if (e && e.editorFeedback !== "accepted")
      e.editorFeedback = "none-observed";
  }

  snapshot(): { counters: InspectorCounters; entries: InspectorEntry[] } {
    return { counters: { ...this.counters }, entries: [...this.entries] };
  }

  reset() {
    this.latencies = [];
    this.samples = [];
    Object.assign(this.counters, emptyCounters());
    this.entries = [];
    this.byId.clear();
  }
}

// ---- report -----------------------------------------------------------------------------------

const ms = (n: number | undefined) =>
  n === undefined || Number.isNaN(n) ? "-" : `${Math.round(n)} ms`;

function explain(e: InspectorEntry): string {
  switch (e.outcome) {
    case "returned":
    case "cache-hit": {
      const via =
        e.outcome === "cache-hit" ? "from the cache" : "from the model";
      const editor =
        e.returnedToEditor === false
          ? "NOT handed to VS Code"
          : e.editorFeedback === "accepted"
            ? "handed to VS Code and accepted"
            : e.editorFeedback === "none-observed"
              ? "handed to VS Code; no accept observed (it may not have been displayed, or was ignored)"
              : "handed to VS Code (display not observable)";
      return `suggestion ${via}, ${editor}`;
    }
    case "no-completion":
      return `the model returned nothing usable${e.reason ? ` (${e.reason})` : ""}`;
    case "discarded":
      return `the model answered but the answer was discarded: ${e.reason ?? "unknown reason"}`;
    case "cancelled":
      return `cancelled before an answer was ready${e.reason ? ` (${e.reason})` : ""}`;
    case "stale":
      return `answer ready but not shown: the editor moved on (${e.staleReason ?? e.reason ?? "stale"})`;
    case "debounced":
      return "superseded by a newer keystroke before the debounce ended; no model request";
    case "prefiltered":
      return `not attempted: ${e.reason ?? "disabled for this file"}`;
    case "no-model":
      return "not attempted: no autocomplete model is configured";
    case "error":
      return `failed: ${e.reason ?? "error"}`;
  }
}

export function renderInspectorReport(
  data: { counters: InspectorCounters; entries: InspectorEntry[] },
  cache?: CacheStats,
  limit = 30,
): string {
  const c = data.counters;
  const lines: string[] = [];
  lines.push("# Autocomplete inspector");
  lines.push("");
  lines.push(
    "Nothing in this report contains code, prompts, completions or file paths. " +
      "'Handed to VS Code' is what the extension knows; whether VS Code drew the suggestion is not observable.",
  );
  lines.push("");
  lines.push("## Counters (since the extension started or the last reset)");
  lines.push(`- requests: ${c.requests}`);
  lines.push(`- answered from cache: ${c.cacheHits}`);
  lines.push(`- superseded while debouncing: ${c.debounced}`);
  lines.push(`- cancelled: ${c.cancelled}`);
  lines.push(`- rejected as stale: ${c.staleRejected}`);
  lines.push(`- model returned nothing usable: ${c.noCompletion}`);
  lines.push(`- discarded after post-processing: ${c.discarded}`);
  lines.push(`- errors: ${c.errors}`);
  lines.push(`- handed to VS Code: ${c.returned}`);
  lines.push(`- accepted: ${c.accepted}`);
  lines.push(`- no accept observed within the wait: ${c.noAcceptObserved}`);
  if (cache) {
    const total = cache.hits + cache.misses;
    lines.push("");
    lines.push("## Completion cache");
    lines.push(
      `- entries: ${cache.entries}, approx. memory: ${(cache.approxBytes / 1024).toFixed(1)} KB`,
    );
    lines.push(
      `- lookups: ${total}, hits: ${cache.hits} (${total ? Math.round((100 * cache.hits) / total) : 0}%), expired: ${cache.expired}, evicted: ${cache.evicted}`,
    );
  }
  lines.push("");
  const shown = data.entries.slice(-limit).reverse();
  lines.push(`## Last ${shown.length} requests (newest first)`);
  if (shown.length === 0) {
    lines.push(
      "No entries yet. Per-request detail is only kept while the inspector is enabled.",
    );
  }
  for (const e of shown) {
    lines.push("");
    lines.push(
      `### ${new Date(e.at).toLocaleTimeString()}  ${e.id}  [${e.trigger}]`,
    );
    lines.push(`- result: ${explain(e)}`);
    const meta = [
      e.strategy && `strategy ${e.strategy}`,
      e.profile && `context ${e.profile}`,
      e.promptFormat && `format ${e.promptFormat}`,
      e.promptTokensEstimate !== undefined &&
        `~${e.promptTokensEstimate} prompt tokens`,
    ].filter(Boolean);
    if (meta.length) lines.push(`- ${meta.join(", ")}`);
    if (e.stages) {
      const s = e.stages;
      lines.push(
        `- time: total ${ms(s.totalMs)} (debounce ${ms(s.debounceMs)}, parse ${ms(s.parseMs)}, context ${ms(s.contextMs)}, prompt ${ms(s.promptMs)}, first token ${ms(s.ttftMs)}, model ${ms(s.modelMs)}, post ${ms(s.postMs)}${s.returnedMs !== undefined ? `, to editor ${ms(s.returnedMs)}` : ""})`,
      );
    }
    if (e.sources.length) {
      lines.push(
        "- context: " +
          e.sources
            .map(
              (s) =>
                `${s.name} ${s.status}${s.count !== undefined ? ` (${s.count})` : ""}${s.reason ? ` [${s.reason}]` : ""}`,
            )
            .join("; "),
      );
    }
    if (e.completionChars !== undefined) {
      lines.push(
        `- suggestion: ${e.completionChars} characters, ${e.completionLines ?? 1} line(s)${e.cleanedUp?.length ? `, cleaned up: ${e.cleanedUp.join(", ")}` : ""}`,
      );
    }
  }
  return lines.join("\n") + "\n";
}

export function renderStats(s: AutocompleteSummary): string {
  const show = (v: number | undefined, unit = "") =>
    v === undefined ? "not observed yet" : `${v}${unit}`;
  return [
    "# Autocomplete statistics",
    "",
    "Since the extension started or the last reset. Kept in memory only; no code, prompts,",
    "completions or file paths are recorded.",
    "",
    "| | |",
    "|---|---|",
    `| Requests | ${s.requests} |`,
    `| Suggestions handed to VS Code | ${s.suggestions} |`,
    `| Accepted | ${s.accepted} |`,
    `| Acceptance | ${show(s.acceptancePercent, "%")} |`,
    `| Median latency | ${show(s.latencyMedianMs, " ms")} |`,
    `| 95th percentile latency | ${show(s.latencyP95Ms, " ms")} |`,
    `| Answered from the completion cache | ${show(s.cacheHitPercent, "%")} |`,
    `| Cancelled | ${s.cancelled} |`,
    `| Superseded while debouncing | ${s.debounced} |`,
    `| Generation speed (server, median) | ${show(s.tokensPerSecond, " tok/s")} |`,
    `| Prompt taken from the server's cache | ${show(s.promptReusePercent, "%")} |`,
    "",
    "Whether VS Code actually drew a suggestion is not observable, so acceptance is measured",
    "against suggestions handed to it. llama.cpp reports speed and cache use at the end of a",
    "request; one that is cut off early (a single-line completion) reports nothing unless it",
    "uses `/infill` or `requestOptions.extraBodyProperties.timings_per_token: true` is set.",
    "",
  ].join("\n");
}
