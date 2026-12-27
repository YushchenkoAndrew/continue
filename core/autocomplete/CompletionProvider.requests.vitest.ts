/**
 * Request management of the CompletionProvider (cache first, manual trigger, abandoned requests,
 * cache scope, inspector), against a fake model and an in-memory IDE. No llama.cpp involved.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AutocompleteInspector } from "./util/AutocompleteInspector";

const FILE = "file:///ws/a.ts";
const TEXT = "function add(a: number, b: number) {\n  const sum = \n}\n";
const POS = { line: 1, character: "  const sum = ".length };

let n = 0;
const uniq = () => `\n// u${n++}`;

function fakeIde() {
  return new Proxy(
    {
      readFile: async () => "",
      getWorkspaceDirs: async () => ["file:///ws"],
      getClipboardContent: async () => ({ text: "", copiedAt: "" }),
      getUniqueId: async () => "id",
      getIdeInfo: async () => ({ ideType: "vscode" }),
      getRepoName: async () => "ws",
      fileExists: async () => true,
      getFileStats: async () => ({}),
    } as any,
    {
      get: (t, k: string) => (k in t ? (t as any)[k] : async () => undefined),
    },
  );
}

function fakeModel(completion = "a + b;", ttft = 20) {
  const log: { aborted: boolean }[] = [];
  const llm: any = {
    model: "qwen2.5-coder-1.5b",
    title: "fake",
    providerName: "llama.cpp",
    underlyingProviderName: "llama.cpp",
    completionOptions: {},
    autocompleteOptions: {},
    supportsFim: () => false,
    countTokens: (t: string) => Math.ceil(t.length / 3.5),
    async *streamComplete(_p: string, signal: AbortSignal) {
      const entry = { aborted: false };
      log.push(entry);
      signal.addEventListener("abort", () => (entry.aborted = true), {
        once: true,
      });
      await new Promise<void>((r) => {
        const t = setTimeout(r, ttft);
        signal.addEventListener("abort", () => (clearTimeout(t), r()), {
          once: true,
        });
      });
      if (!signal.aborted) yield completion;
    },
  };
  return { llm, log };
}

async function provider(
  model: ReturnType<typeof fakeModel>,
  opts: Record<string, unknown> = {},
) {
  const { CompletionProvider } = await import("./CompletionProvider");
  const config = {
    tabAutocompleteOptions: { debounceDelay: 40, modelTimeout: 2000, ...opts },
    selectedModelByRole: { autocomplete: model.llm },
  };
  return new CompletionProvider(
    { loadConfig: async () => ({ config }) } as any,
    fakeIde(),
    async () => model.llm,
    () => {},
    async () => [],
  );
}

let id = 0;
const req = (text: string) =>
  ({
    completionId: `r${id++}`,
    filepath: FILE,
    pos: POS,
    isUntitledFile: false,
    recentlyVisitedRanges: [],
    recentlyEditedRanges: [],
    manuallyPassFileContents: text,
    receivedAt: Date.now(),
  }) as any;

async function run(
  p: any,
  text: string,
  opts: { force?: boolean; signal?: AbortSignal } = {},
) {
  const t0 = performance.now();
  const outcome = await p.provideInlineCompletionItems(
    req(text),
    opts.signal ?? new AbortController().signal,
    opts.force,
  );
  return { outcome, ms: performance.now() - t0 };
}

beforeAll(() => {
  process.env.CONTINUE_GLOBAL_DIR = fs.mkdtempSync(
    path.join(os.tmpdir(), "acreq-"),
  );
});
afterAll(() => {
  AutocompleteInspector.get().enabled = false;
});

describe("CompletionProvider request management", () => {
  it("answers a repeated request from the cache without debounce or model", async () => {
    const model = fakeModel();
    const p = await provider(model);
    const text = TEXT + uniq();
    const first = await run(p, text);
    expect(first.outcome?.completion).toBe("a + b;");
    expect(first.outcome?.cacheHit).toBe(false);
    const second = await run(p, text);
    expect(second.outcome?.cacheHit).toBe(true);
    expect(second.outcome?.completion).toBe("a + b;");
    expect(model.log.length).toBe(1);
    expect(second.ms).toBeLessThan(first.ms / 2);
    expect(second.ms).toBeLessThan(40); // faster than the debounce delay
  });

  it("a manual trigger skips the cache and asks the model again", async () => {
    const model = fakeModel();
    const p = await provider(model);
    const text = TEXT + uniq();
    await run(p, text);
    const forced = await run(p, text, { force: true });
    expect(forced.outcome?.cacheHit).toBe(false);
    expect(model.log.length).toBe(2);
  });

  it("does not share cache entries between prompt formats", async () => {
    const text = TEXT + uniq();
    const a = fakeModel("one;");
    const pa = await provider(a, { fimFormat: "qwen" });
    await run(pa, text);
    const b = fakeModel("two;");
    const pb = await provider(b, { fimFormat: "deepseek" });
    const r = await run(pb, text);
    expect(r.outcome?.cacheHit).toBe(false);
    expect(r.outcome?.completion).toBe("two;");
  });

  it("aborts the model request of a cancelled request nobody follows up", async () => {
    const model = fakeModel("a + b;", 3000);
    const p = await provider(model, { debounceDelay: 10 });
    const ctrl = new AbortController();
    const pending = run(p, TEXT + uniq(), { signal: ctrl.signal });
    await new Promise((r) => setTimeout(r, 150)); // the model request has started
    expect(model.log.length).toBe(1);
    ctrl.abort();
    expect((await pending).outcome).toBeUndefined();
    expect(model.log[0].aborted).toBe(true); // propagated by the abort of the token itself
  }, 10_000);

  it("keeps a running generation when a newer request follows the cancelled one", async () => {
    const model = fakeModel("a + b;", 300);
    const p = await provider(model, { debounceDelay: 10 });
    const text = TEXT + uniq();
    const ctrl = new AbortController();
    const first = run(p, text, { signal: ctrl.signal });
    await new Promise((r) => setTimeout(r, 120));
    ctrl.abort();
    const second = await run(p, text);
    await first;
    expect(second.outcome?.completion).toBe("a + b;");
    expect(model.log.length).toBe(1); // reused, not restarted
  }, 10_000);
});

describe("inspector", () => {
  it("records why requests ended, without code", async () => {
    const inspector = AutocompleteInspector.get();
    inspector.reset();
    inspector.enabled = true;
    const model = fakeModel();
    const p = await provider(model);
    const text = TEXT + uniq();
    await run(p, text);
    await run(p, text);
    const { counters, entries } = inspector.snapshot();
    expect(counters.requests).toBe(2);
    expect(counters.cacheHits).toBe(1);
    expect(entries.map((e) => e.outcome)).toEqual(
      expect.arrayContaining(["returned", "cache-hit"]),
    );
    const dump = JSON.stringify(entries);
    expect(dump).not.toContain("const sum");
    expect(dump).not.toContain("a + b");
    expect(dump).not.toContain("file:///ws");
    expect(
      entries.find((e) => e.outcome === "returned")?.sources.length,
    ).toBeGreaterThan(0);
    inspector.enabled = false;
    inspector.reset();
  });
});
