/**
 * llama.cpp's native fill-in-the-middle endpoint, `POST /infill`. The server takes the code before
 * and after the cursor plus other files and lays them out with the model's own FIM tokens, so no
 * prompt template is involved. Used only when the model has `useNativeInfill` set; any refusal by
 * the server falls back to the ordinary request.
 *
 * Checked against llama.cpp 1.0.0 (tools/server): the router proxies it by the `model` field, and
 * the model needs FIM prefix, suffix and middle tokens (Qwen2.5-Coder has them).
 */
import { fetchwithRequestOptions, streamSse } from "@continuedev/fetch";

import { CompletionOptions, ILLM } from "../../index.js";
import { reportServerTimings } from "../../llm/serverTimings.js";

export interface InfillInput {
  prefix: string;
  suffix: string;
  /** other files, shown to the model before the current one */
  extra: { filename: string; text: string }[];
}

/** Thrown before any text arrived when the server cannot serve `/infill` for this model. */
export class InfillUnsupportedError extends Error {}

/** `/infill` lives at the server root, not under the OpenAI-compatible `/v1`. */
export function infillEndpoint(apiBase: string): URL {
  const base = apiBase.replace(/\/+$/, "").replace(/\/v1$/, "");
  return new URL(`${base}/infill`);
}

export function infillBody(
  model: string,
  input: InfillInput,
  options: Partial<CompletionOptions>,
) {
  return {
    model,
    input_prefix: input.prefix,
    input_suffix: input.suffix,
    input_extra: input.extra,
    n_predict: options.maxTokens,
    temperature: options.temperature,
    top_p: options.topP,
    top_k: options.topK,
    min_p: options.minP,
    frequency_penalty: options.frequencyPenalty,
    presence_penalty: options.presencePenalty,
    stop: options.stop,
    cache_prompt: true,
    // lets the server keep the unchanged tail of the prompt when the start of the window moves
    n_cache_reuse: 64,
    // timings in every chunk, so a completion that is cut off early is still measured
    timings_per_token: true,
    stream: true,
  };
}

/** Why a server turned `/infill` down, and whether asking again is pointless. */
const refused = new Set<string>();

export function infillRefused(llm: ILLM): boolean {
  return refused.has(`${llm.apiBase}|${llm.model}`);
}

export function resetInfillRefusals() {
  refused.clear();
}

export async function* streamInfill(
  llm: ILLM,
  input: InfillInput,
  signal: AbortSignal,
  options: Partial<CompletionOptions>,
): AsyncGenerator<string> {
  if (!llm.apiBase) throw new InfillUnsupportedError("no apiBase");
  // not llm.fetch: that one throws on an error status, and the status decides the fallback here.
  // This helper also adds requestOptions.extraBodyProperties to the body.
  const response = await fetchwithRequestOptions(
    infillEndpoint(llm.apiBase),
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(llm.apiKey ? { Authorization: `Bearer ${llm.apiKey}` } : {}),
      },
      body: JSON.stringify(infillBody(llm.model, input, options)),
      signal,
    },
    llm.requestOptions,
  );

  if (response.status === 499) return; // cancelled
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    // 404: no such route (not llama.cpp). 501: the model has no FIM tokens.
    if (response.status === 404 || response.status === 501) {
      refused.add(`${llm.apiBase}|${llm.model}`);
    }
    throw new InfillUnsupportedError(`HTTP ${response.status} ${detail}`);
  }

  for await (const chunk of streamSse(response as any)) {
    reportServerTimings(llm.model, "infill", chunk, signal);
    if (chunk.error) {
      throw new Error(chunk.error.message ?? "infill stream failed");
    }
    if (chunk.content) yield chunk.content;
    if (chunk.stop) return;
  }
}
