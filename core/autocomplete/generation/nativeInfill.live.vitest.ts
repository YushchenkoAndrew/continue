/**
 * The adapter against a real llama.cpp server. Skipped unless LLAMA_URL is set:
 *
 *   LLAMA_URL=http://localhost:11434/v1 LLAMA_MODEL=qwen2.5-coder:7b \
 *     npx vitest run autocomplete/generation/nativeInfill.live.vitest.ts
 */
import { describe, expect, it } from "vitest";

import { onServerTimings, ServerTimings } from "../../llm/serverTimings.js";

import { resetInfillRefusals, streamInfill } from "./nativeInfill.js";

const URL_ = process.env.LLAMA_URL;
const MODEL = process.env.LLAMA_MODEL ?? "qwen2.5-coder:7b";

describe.skipIf(!URL_)("live /infill", () => {
  it("streams chunks and reports timings; a second request hits the cache", async () => {
    resetInfillRefusals();
    const llm: any = { model: MODEL, apiBase: URL_ };
    const reports: ServerTimings[] = [];
    const off = onServerTimings((t) => reports.push(t));
    const input = {
      prefix: "export function add(a: number, b: number) {\n  return ",
      suffix: "\n}\n",
      extra: [{ filename: "t.ts", text: "export type N = number;" }],
    };
    for (let i = 0; i < 2; i++) {
      for await (const _ of streamInfill(
        llm,
        input,
        new AbortController().signal,
        { maxTokens: 8, temperature: 0 },
      )) {
        // the content depends on the model
      }
    }
    off();
    console.log(reports.map(({ signal, ...r }) => r));
    expect(reports).toHaveLength(2);
    expect(reports[1].cachedTokens).toBeGreaterThan(0);
  });

  it("stops the request when it is cancelled", async () => {
    const controller = new AbortController();
    const llm: any = { model: MODEL, apiBase: URL_ };
    const run = async () => {
      let chunks = 0;
      for await (const _ of streamInfill(
        llm,
        { prefix: "const x = ", suffix: "", extra: [] },
        controller.signal,
        { maxTokens: 512, temperature: 0 },
      )) {
        if (++chunks === 2) controller.abort();
      }
      return chunks;
    };
    const chunks = await run().catch((e) => {
      expect(String(e.name)).toMatch(/Abort/);
      return 2;
    });
    expect(chunks).toBeLessThan(20);
  });
});
