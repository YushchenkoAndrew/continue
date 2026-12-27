import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ILLM } from "../../index.js";
import { onServerTimings, ServerTimings } from "../../llm/serverTimings.js";

import { CompletionStreamer } from "./CompletionStreamer.js";
// the request leaves through the shared fetch helper; the fake model object carries the response
const transport = vi.hoisted(() => ({ fetch: undefined as any }));
vi.mock("@continuedev/fetch", async (original) => ({
  ...(await original<typeof import("@continuedev/fetch")>()),
  fetchwithRequestOptions: (url: URL, init: RequestInit) =>
    transport.fetch(url, init),
}));

import {
  infillBody,
  infillEndpoint,
  InfillUnsupportedError,
  resetInfillRefusals,
  streamInfill,
} from "./nativeInfill.js";

const INPUT = { prefix: "function f() {\n  ", suffix: "\n}\n", extra: [] };

function sse(...events: object[]) {
  return new Response(
    events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

function fakeLlm(fetch: any, extra: object = {}): ILLM {
  transport.fetch = fetch;
  return {
    model: "qwen2.5-coder:7b",
    apiBase: "http://localhost:11434/v1/",
    completionOptions: {},
    supportsFim: () => false,
    streamComplete: async function* () {
      yield "from-prompt";
    },
    ...extra,
  } as any;
}

async function collect(stream: AsyncGenerator<string>) {
  let text = "";
  for await (const chunk of stream) text += chunk;
  return text;
}

beforeEach(() => resetInfillRefusals());

describe("infill request", () => {
  it("targets /infill at the server root, not under /v1", () => {
    for (const base of [
      "http://localhost:11434/v1",
      "http://localhost:11434/v1/",
      "http://localhost:11434",
    ]) {
      expect(infillEndpoint(base).href).toBe("http://localhost:11434/infill");
    }
    expect(infillEndpoint("http://host/llama/v1/").href).toBe(
      "http://host/llama/infill",
    );
  });

  it("sends the parts, the router model name and prompt caching", () => {
    const body = infillBody(
      "m",
      { ...INPUT, extra: [{ filename: "a.ts", text: "export type A = 1;" }] },
      { maxTokens: 64, temperature: 0.01, stop: ["\n\n"] },
    );
    expect(body).toMatchObject({
      model: "m",
      input_prefix: INPUT.prefix,
      input_suffix: INPUT.suffix,
      input_extra: [{ filename: "a.ts", text: "export type A = 1;" }],
      n_predict: 64,
      stop: ["\n\n"],
      cache_prompt: true,
      stream: true,
    });
  });
});

describe("infill stream", () => {
  let reports: ServerTimings[];
  let off: () => void;
  beforeEach(() => {
    reports = [];
    off = onServerTimings((t) => reports.push(t));
  });
  afterEach(() => off());

  it("yields the content and reports the server timings", async () => {
    const fetch = vi.fn(async () =>
      sse(
        { content: "return ", stop: false },
        { content: "1;", stop: false },
        {
          content: "",
          stop: true,
          timings: {
            cache_n: 40,
            prompt_n: 3,
            predicted_n: 2,
            predicted_per_second: 25,
          },
        },
      ),
    );
    const text = await collect(
      streamInfill(fakeLlm(fetch), INPUT, new AbortController().signal, {}),
    );
    expect(text).toBe("return 1;");
    expect(reports[0]).toMatchObject({
      source: "infill",
      cachedTokens: 40,
      promptTokens: 3,
      tokensPerSecond: 25,
    });
  });

  it("raises a distinct error before any text when the server refuses", async () => {
    const fetch = async () =>
      new Response("Infill is not supported by this model", { status: 501 });
    await expect(
      collect(
        streamInfill(fakeLlm(fetch), INPUT, new AbortController().signal, {}),
      ),
    ).rejects.toBeInstanceOf(InfillUnsupportedError);
  });

  it("surfaces an error sent inside the stream", async () => {
    const fetch = async () => sse({ error: { message: "slot unavailable" } });
    await expect(
      collect(
        streamInfill(fakeLlm(fetch), INPUT, new AbortController().signal, {}),
      ),
    ).rejects.toThrow("slot unavailable");
  });
});

describe("streamer with useNativeInfill", () => {
  const helper = (useNativeInfill: boolean) =>
    ({
      filepath: "file:///a.ts",
      lang: { name: "TypeScript" },
      prunedSuffix: INPUT.suffix,
      fullPrefix: INPUT.prefix,
      modelName: "qwen2.5-coder:7b",
      input: { forced: true },
      options: {
        useNativeInfill,
        transform: false,
        maxPromptTokens: 1024,
      },
    }) as any;

  const run = (llm: ILLM, on: boolean) =>
    collect(
      new CompletionStreamer(() => {}).streamCompletionWithFilters(
        new AbortController().signal,
        llm,
        INPUT.prefix,
        INPUT.suffix,
        "<|fim_prefix|>",
        false,
        {},
        helper(on),
        INPUT,
      ),
    );

  it("is not used unless enabled", async () => {
    const fetch = vi.fn();
    expect(await run(fakeLlm(fetch), false)).toBe("from-prompt");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses the endpoint when enabled", async () => {
    const fetch = vi.fn(async () =>
      sse({ content: "from-infill", stop: false }, { stop: true }),
    );
    expect(await run(fakeLlm(fetch), true)).toBe("from-infill");
  });

  it("falls back within the same completion and stops asking a server without the route", async () => {
    const fetch = vi.fn(async () => new Response("nope", { status: 404 }));
    const llm = fakeLlm(fetch);
    expect(await run(llm, true)).toBe("from-prompt");
    expect(await run(llm, true)).toBe("from-prompt");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
