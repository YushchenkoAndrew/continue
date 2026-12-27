/**
 * llama.cpp's server attaches a `timings` object to the last chunk of a streamed response. It is
 * the only source for how much of a prompt was actually reprocessed, so it is picked up where the
 * stream is read and handed to whoever is interested (autocomplete statistics, the model status
 * item). Other servers send no such object and nothing is reported.
 */
export interface ServerTimings {
  model: string;
  source: "completion" | "chat" | "infill";
  /** prompt tokens taken from the slot's cache */
  cachedTokens?: number;
  /** prompt tokens that had to be processed */
  promptTokens?: number;
  promptMs?: number;
  generatedTokens?: number;
  tokensPerSecond?: number;
  /** identifies the request when the caller passed its own signal */
  signal?: AbortSignal;
}

type Listener = (timings: ServerTimings) => void;

const listeners = new Set<Listener>();

export function onServerTimings(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const num = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

/** `chunk` is a parsed stream chunk; nothing happens unless it carries `timings`. */
export function reportServerTimings(
  model: string,
  source: ServerTimings["source"],
  chunk: unknown,
  signal?: AbortSignal,
): void {
  const t = (chunk as { timings?: Record<string, unknown> } | undefined)
    ?.timings;
  if (!t || listeners.size === 0) return;
  const report: ServerTimings = {
    model,
    source,
    cachedTokens: num(t.cache_n),
    promptTokens: num(t.prompt_n),
    promptMs: num(t.prompt_ms),
    generatedTokens: num(t.predicted_n),
    tokensPerSecond: num(t.predicted_per_second),
    signal,
  };
  for (const listener of listeners) {
    try {
      listener(report);
    } catch (e) {
      console.warn("[server timings] listener failed", e);
    }
  }
}
