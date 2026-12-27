/**
 * Autocomplete pipeline benchmark (SYNTHETIC MODEL, no llama.cpp).
 *
 * Drives the real CompletionProvider (debounce, parse, context, prompt, cache, stream pipeline,
 * post-processing, cancellation) with
 *   - an in-memory IDE that counts every call (the stand-in for IPC to the editor),
 *   - a fake model with a fixed time-to-first-token and a fixed time per chunk.
 * The fake model removes model variance so that what is measured is this extension's own
 * overhead and its request management. It says nothing about real model speed.
 *
 *   AC_BENCH=1 AC_BENCH_OUT=/tmp/x.json npx vitest run autocomplete/bench/acBench.vitest.ts
 *
 * Skipped unless AC_BENCH is set.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ENABLED = !!process.env.AC_BENCH;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acbench-"));
process.env.CONTINUE_GLOBAL_DIR = dir;

const TTFT_MS = Number(process.env.AC_BENCH_TTFT ?? 120);
const CHUNK_MS = Number(process.env.AC_BENCH_CHUNK ?? 15);
const DEBOUNCE_MS = Number(process.env.AC_BENCH_DEBOUNCE ?? 150);

function pct(xs: number[], p: number): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
}
const stats = (xs: number[]) => ({
  n: xs.length,
  p50: +pct(xs, 50).toFixed(1),
  p95: +pct(xs, 95).toFixed(1),
  max: +Math.max(...xs).toFixed(1),
});

// ---- synthetic project ------------------------------------------------------------------

function bigTsFile(kb: number): string {
  const parts: string[] = [
    `import { UserService } from "./user.service";`,
    `import type { Order } from "./order";`,
    "",
  ];
  let i = 0;
  while (parts.join("\n").length < kb * 1024) {
    parts.push(
      `export function handler${i}(input: Order, svc: UserService): number {`,
      `  const total = input.items.reduce((sum, it) => sum + it.price * it.qty, ${i});`,
      `  if (total > ${i * 10}) {`,
      `    return svc.discount(total) + ${i};`,
      `  }`,
      `  return total;`,
      `}`,
      "",
    );
    i++;
  }
  return parts.join("\n");
}

const FILES: Record<string, string> = {
  "file:///ws/empty.ts": "",
  "file:///ws/fn.ts": `import { UserService } from "./user.service";\n\nexport function add(a: number, b: number): number {\n  const sum = \n  return sum;\n}\n`,
  "file:///ws/nested.ts": `export function outer(xs: number[]) {\n  function inner(x: number) {\n    return xs.map((y) => {\n      const z = \n      return z;\n    });\n  }\n  return inner(1);\n}\n`,
  "file:///ws/big.ts": bigTsFile(200),
  "file:///ws/user.service.ts": `export class UserService {\n  discount(total: number): number { return total * 0.9; }\n  find(id: string): Promise<{ id: string; name: string }> { return Promise.resolve({ id, name: "x" }); }\n}\n`,
  "file:///ws/order.ts": `export interface Order { items: { price: number; qty: number }[]; id: string }\n`,
  "file:///ws/other.ts": `export const other = 1;\n`,
};

/** `extra` inserted at the (line, character) position: right after the cursor if the cursor is there. */
function insertAtPos(
  text: string,
  pos: { line: number; character: number },
  extra: string,
): string {
  const lines = text.split("\n");
  let off = 0;
  for (let i = 0; i < pos.line; i++) off += lines[i].length + 1;
  off += pos.character;
  return text.slice(0, off) + extra + text.slice(off);
}

function posOf(
  text: string,
  marker: string,
): { line: number; character: number; text: string } {
  const idx = text.indexOf(marker);
  if (idx < 0) throw new Error("marker not found: " + marker);
  const before = text.slice(0, idx + marker.length);
  const lines = before.split("\n");
  return {
    line: lines.length - 1,
    character: lines[lines.length - 1].length,
    text,
  };
}

// ---- fakes ------------------------------------------------------------------------------

function makeIde() {
  const calls: Record<string, number> = {};
  const count = (n: string) => (calls[n] = (calls[n] ?? 0) + 1);
  const files: Record<string, string> = { ...FILES };
  const ide: any = new Proxy(
    {
      files,
      calls,
      readFile: async (u: string) => {
        count("readFile");
        return files[u] ?? "";
      },
      getWorkspaceDirs: async () => {
        count("getWorkspaceDirs");
        return ["file:///ws"];
      },
      getClipboardContent: async () => {
        count("getClipboardContent");
        return { text: "", copiedAt: new Date().toISOString() };
      },
      getUniqueId: async () => (count("getUniqueId"), "id"),
      getIdeInfo: async () => (count("getIdeInfo"), { ideType: "vscode" }),
      getRepoName: async () => (count("getRepoName"), "ws"),
      fileExists: async (u: string) => (count("fileExists"), u in files),
      getFileStats: async () => (count("getFileStats"), {}),
    },
    {
      get(t: any, k: string) {
        if (k in t) return t[k];
        return async () => {
          count(k);
          return undefined;
        };
      },
    },
  );
  return ide;
}

interface FakeModel {
  llm: any;
  requests: () => number;
  /** the time each request was started and aborted (for cancellation latency) */
  log: { startedAt: number; abortedAt?: number; stoppedAt?: number }[];
}

function makeModel(
  completion: string,
  ttft = TTFT_MS,
  chunk = CHUNK_MS,
): FakeModel {
  const log: FakeModel["log"] = [];
  const llm: any = {
    model: "qwen2.5-coder-1.5b",
    title: "fake",
    providerName: "llama.cpp",
    underlyingProviderName: "llama.cpp",
    completionOptions: { temperature: 0.01 },
    autocompleteOptions: {},
    supportsFim: () => false,
    countTokens: (t: string) => Math.ceil(t.length / 3.5),
    async *streamComplete(_prompt: string, signal: AbortSignal) {
      const entry: FakeModel["log"][number] = { startedAt: performance.now() };
      log.push(entry);
      signal.addEventListener(
        "abort",
        () => (entry.abortedAt = performance.now()),
        { once: true },
      );
      const sleep = (ms: number) =>
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, ms);
          signal.addEventListener("abort", () => (clearTimeout(t), resolve()), {
            once: true,
          });
        });
      await sleep(ttft);
      for (let i = 0; i < completion.length && !signal.aborted; i += 6) {
        yield completion.slice(i, i + 6);
        await sleep(chunk);
      }
      entry.stoppedAt = performance.now();
    },
  };
  return { llm, requests: () => log.length, log };
}

async function makeProvider(
  model: FakeModel,
  ide: any,
  opts: Record<string, unknown> = {},
) {
  const { CompletionProvider } = await import("../CompletionProvider");
  const config = {
    tabAutocompleteOptions: {
      debounceDelay: DEBOUNCE_MS,
      modelTimeout: 2000,
      ...opts,
    },
    selectedModelByRole: { autocomplete: model.llm },
  };
  const configHandler: any = { loadConfig: async () => ({ config }) };
  return new CompletionProvider(
    configHandler,
    ide,
    async () => model.llm,
    () => {},
    async () => [],
  );
}

let idCounter = 0;
let uniqCounter = 0;
/** A comment after the cursor that is different every time, so the cache cannot answer. */
const uniq = () => `// u${uniqCounter++}\n`;
function input(
  filepath: string,
  pos: { line: number; character: number },
  text?: string,
): any {
  return {
    completionId: `c${idCounter++}`,
    filepath,
    pos: { line: pos.line, character: pos.character },
    isUntitledFile: false,
    recentlyVisitedRanges: [],
    recentlyEditedRanges: [],
    manuallyPassFileContents: text,
    receivedAt: Date.now(),
  };
}

/** One request through the provider, wall time from call to result. */
async function one(
  provider: any,
  inp: any,
  opts: { signal?: AbortSignal; force?: boolean } = {},
) {
  const t0 = performance.now();
  const outcome = await provider.provideInlineCompletionItems(
    inp,
    opts.signal ?? new AbortController().signal,
    opts.force,
  );
  return { ms: performance.now() - t0, outcome };
}

const results: Record<string, unknown> = {
  note: "SYNTHETIC: fake model (ttft/chunk below), in-memory IDE. Measures extension overhead, not model speed.",
  config: { ttftMs: TTFT_MS, chunkMs: CHUNK_MS, debounceMs: DEBOUNCE_MS },
};

describe.skipIf(!ENABLED)("autocomplete pipeline benchmark", () => {
  const REPS = Number(process.env.AC_BENCH_REPS ?? 8);

  it("single completions in different files (force: no debounce)", async () => {
    const out: Record<string, unknown> = {};
    const cases: [string, string, string][] = [
      ["1 empty file", "file:///ws/empty.ts", ""],
      ["2 inside function", "file:///ws/fn.ts", "const sum = "],
      [
        "3 large ts file (200 KB)",
        "file:///ws/big.ts",
        "return svc.discount(total) + 10;",
      ],
      ["5 nested functions", "file:///ws/nested.ts", "const z = "],
    ];
    for (const [name, file, marker] of cases) {
      const ide = makeIde();
      const model = makeModel("a + b;\n");
      const provider = await makeProvider(model, ide);
      const text = FILES[file];
      const pos = marker ? posOf(text, marker) : { line: 0, character: 0 };
      const total: number[] = [];
      const ctx: number[] = [];
      const ttft: number[] = [];
      const prompt: number[] = [];
      let ipc = 0;
      for (let i = 0; i < REPS; i++) {
        // a fresh prefix each time so that the cache cannot answer
        const before = Object.values(
          ide.calls as Record<string, number>,
        ).reduce((a, b) => a + b, 0);
        const { ms, outcome } = await one(
          provider,
          input(
            file,
            // unique text right after the cursor: inside the prompt window whatever the file size
            // (text at the end of a big file is cut off by the window and would not make the
            // request unique, so the cache could answer it)
            { line: pos.line, character: pos.character },
            insertAtPos(text, pos, ` /*${uniq().trim()}*/`),
          ),
          { force: true },
        );
        ipc +=
          Object.values(ide.calls as Record<string, number>).reduce(
            (a, b) => a + b,
            0,
          ) - before;
        total.push(ms);
        if (outcome) {
          ctx.push(outcome.contextTime ?? NaN);
          prompt.push((outcome.prompt?.length ?? 0) / 3.5);
          const t = outcome.timings;
          if (t?.ttftMs !== undefined) ttft.push(t.ttftMs);
        }
        provider.cancel();
      }
      out[name] = {
        totalMs: stats(total),
        contextMs: ctx.length ? stats(ctx) : null,
        ttftMs: ttft.length ? stats(ttft) : null,
        promptTokensApprox: prompt.length ? Math.round(pct(prompt, 50)) : null,
        ideCallsPerRequest: +(ipc / REPS).toFixed(1),
        modelRequests: model.requests(),
      };
      provider.cancel();
    }
    results["single"] = out;
    expect(out).toBeTruthy();
  }, 120_000);

  it("6 context profiles on the 200 KB file (rich vs fast)", async () => {
    const out: Record<string, unknown> = {};
    for (const profile of ["rich", "fast"]) {
      const ide = makeIde();
      const model = makeModel("a + b;\n");
      // the option is ignored by trees that do not have context profiles
      const provider = await makeProvider(model, ide, {
        contextProfile: profile,
      });
      const text = FILES["file:///ws/big.ts"];
      const pos = posOf(text, "return svc.discount(total) + 10;");
      const total: number[] = [];
      const ctx: number[] = [];
      const prompt: number[] = [];
      const stageLists: Record<string, number[]> = {};
      for (let i = 0; i < REPS; i++) {
        const { ms, outcome } = await one(
          provider,
          input(
            "file:///ws/big.ts",
            { line: pos.line, character: pos.character },
            insertAtPos(text, pos, ` /*${uniq().trim()}*/`),
          ),
          { force: true },
        );
        total.push(ms);
        if (outcome) {
          ctx.push(outcome.contextTime ?? NaN);
          prompt.push((outcome.prompt?.length ?? 0) / 3.5);
          for (const [k, v] of Object.entries(outcome.timings?.stages ?? {})) {
            (stageLists[k] ??= []).push(Number(v));
          }
        }
        provider.cancel();
      }
      out[profile + "Stages"] = Object.fromEntries(
        Object.entries(stageLists).map(([k, v]) => [k, stats(v).p50]),
      );
      out[profile] = {
        totalMs: stats(total),
        contextMs: stats(ctx),
        promptTokensApprox: Math.round(
          prompt.reduce((a, b) => a + b, 0) / Math.max(1, prompt.length),
        ),
      };
    }
    results["profiles"] = out;
  }, 120_000);

  it("4 imported types: context gathering", async () => {
    const ide = makeIde();
    const model = makeModel("find(id);\n");
    const provider = await makeProvider(model, ide);
    const text = FILES["file:///ws/big.ts"];
    const pos = posOf(text, "return svc.discount(total) + 5;");
    const ms: number[] = [];
    const ctx: number[] = [];
    for (let i = 0; i < REPS; i++) {
      const { ms: t, outcome } = await one(
        provider,
        input(
          "file:///ws/big.ts",
          { line: pos.line, character: pos.character },
          insertAtPos(text, pos, ` /*${uniq().trim()}*/`),
        ),
        { force: true },
      );
      ms.push(t);
      ctx.push(outcome?.contextTime ?? NaN);
    }
    results["importedTypes"] = {
      totalMs: stats(ms),
      contextMs: stats(ctx.filter((x) => !isNaN(x))),
      ideCalls: ide.calls,
    };
    provider.cancel();
  }, 60_000);

  it("6/7 backspace and cursor moves: cache reuse", async () => {
    const ide = makeIde();
    const model = makeModel("alpha + beta;\n");
    const provider = await makeProvider(model, ide);
    const base = FILES["file:///ws/fn.ts"];
    const marker = "const sum = ";
    const full = posOf(base, marker);
    // type "al" after the marker, then delete one character at a time
    const withTyped = (typed: string) => {
      const idx = base.indexOf(marker) + marker.length;
      const t = base.slice(0, idx) + typed + base.slice(idx);
      return {
        text: t,
        pos: { line: full.line, character: full.character + typed.length },
      };
    };
    const seq = ["", "a", "al", "alp", "al", "a", "", "a", "al"];
    const times: { typed: string; ms: number; model: number; hit: boolean }[] =
      [];
    for (const typed of seq) {
      const { text, pos } = withTyped(typed);
      const before = model.requests();
      const { ms, outcome } = await one(
        provider,
        input("file:///ws/fn.ts", pos, text),
        { force: false },
      );
      times.push({
        typed,
        ms: +ms.toFixed(1),
        model: model.requests() - before,
        hit: !!outcome?.cacheHit,
      });
    }
    const requests = model.requests();
    results["backspaceAndMoves"] = {
      sequence: times,
      modelRequests: requests,
      requestsForSteps: seq.length,
      cacheHits: times.filter((t) => t.hit).length,
    };
    provider.cancel();
  }, 120_000);

  it("8 rapid typing: only the last keystroke should reach the model", async () => {
    const ide = makeIde();
    const model = makeModel("a + b;\n");
    const provider = await makeProvider(model, ide);
    const text = FILES["file:///ws/fn.ts"] + uniq();
    const pos0 = posOf(text, "const sum = ");
    const KEYS = 12;
    const GAP = 40;
    const t0 = performance.now();
    const promises: Promise<any>[] = [];
    for (let k = 0; k < KEYS; k++) {
      const typed = "abcdefghijklmnop".slice(0, k + 1);
      const idx = text.indexOf("const sum = ") + "const sum = ".length;
      const t = text.slice(0, idx) + typed + text.slice(idx);
      const ac = new AbortController();
      promises.push(
        provider
          .provideInlineCompletionItems(
            input(
              "file:///ws/fn.ts",
              { line: pos0.line, character: pos0.character + typed.length },
              t,
            ),
            ac.signal,
            false,
          )
          .then((o: any) => ({ k, o, at: performance.now() - t0 })),
      );
      await new Promise((r) => setTimeout(r, GAP));
    }
    const settled = await Promise.all(promises);
    results["rapidTyping"] = {
      keystrokes: KEYS,
      gapMs: GAP,
      modelRequests: model.requests(),
      completionsReturned: settled.filter((s) => s.o?.completion).length,
      unnecessaryModelRequests: Math.max(0, model.requests() - 1),
    };
    provider.cancel();
  }, 60_000);

  it("9 stale request: cancellation latency", async () => {
    // The editor cancels (the user moved on) and then does NOT send another request: how long
    // does the model keep generating?
    const returned: number[] = [];
    const modelStop: number[] = [];
    let propagated = 0;
    const N = Math.min(REPS, 3);
    for (let i = 0; i < N; i++) {
      const ide = makeIde();
      const model = makeModel("x".repeat(4000), 60, 25);
      const provider = await makeProvider(model, ide);
      const ac = new AbortController();
      const text = FILES["file:///ws/fn.ts"] + uniq();
      const pos = posOf(text, "const sum = ");
      const p = provider.provideInlineCompletionItems(
        input("file:///ws/fn.ts", pos, text),
        ac.signal,
        true,
      );
      await new Promise((r) => setTimeout(r, 120));
      const abortAt = performance.now();
      ac.abort();
      const outcome = await p;
      returned.push(performance.now() - abortAt);
      expect(outcome).toBeUndefined();
      // wait for the model request to be aborted (or for 3 s)
      const deadline = performance.now() + 3000;
      while (!model.log[0]?.abortedAt && performance.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      if (model.log[0]?.abortedAt) {
        propagated++;
        modelStop.push(model.log[0].abortedAt - abortAt);
      }
    }
    results["staleCancellation"] = {
      abortToProviderReturnMs: stats(returned),
      modelRequestAbortedWithin3s: `${propagated}/${N}`,
      abortToModelAbortMs: modelStop.length ? stats(modelStop) : null,
    };
  }, 60_000);

  it("10 slow local model", async () => {
    const ide = makeIde();
    const model = makeModel("a + b;\n", 1500, 60);
    const provider = await makeProvider(model, ide, { modelTimeout: 5000 });
    const text = FILES["file:///ws/fn.ts"];
    const pos = posOf(text, "const sum = ");
    const ms: number[] = [];
    for (let i = 0; i < 3; i++) {
      const { ms: t } = await one(
        provider,
        input("file:///ws/fn.ts", pos, text + uniq()),
        { force: true },
      );
      ms.push(t);
    }
    results["slowModel"] = { ttftMs: 1500, totalMs: stats(ms) };
    provider.cancel();
  }, 60_000);

  it("11 multiline suggestion", async () => {
    const ide = makeIde();
    const model = makeModel(
      "\n  if (a > b) {\n    return a;\n  }\n  return b;\n}\n",
    );
    const provider = await makeProvider(model, ide);
    const text = "export function max(a: number, b: number): number {";
    const { ms, outcome } = await one(
      provider,
      input("file:///ws/ml.ts", { line: 0, character: text.length }, text),
      { force: true },
    );
    results["multiline"] = {
      ms: +ms.toFixed(1),
      lines: outcome?.numLines ?? 0,
      returned: !!outcome?.completion,
    };
    provider.cancel();
  }, 30_000);

  it("12 concurrent editor activity: two files at once", async () => {
    const ide = makeIde();
    const model = makeModel("a + b;\n");
    const provider = await makeProvider(model, ide);
    const t1 = FILES["file:///ws/fn.ts"] + uniq();
    const t2 = FILES["file:///ws/nested.ts"] + uniq();
    const t0 = performance.now();
    const [r1, r2] = await Promise.all([
      one(provider, input("file:///ws/fn.ts", posOf(t1, "const sum = "), t1), {
        force: true,
      }),
      one(
        provider,
        input("file:///ws/nested.ts", posOf(t2, "const z = "), t2),
        { force: true },
      ),
    ]);
    results["concurrent"] = {
      bothReturned: !!r1.outcome && !!r2.outcome,
      firstReturned: !!r1.outcome,
      secondReturned: !!r2.outcome,
      wallMs: +(performance.now() - t0).toFixed(1),
      modelRequests: model.requests(),
    };
    provider.cancel();
  }, 30_000);

  it("force-trigger bypasses the cache; a repeated request is answered without waiting", async () => {
    const ide = makeIde();
    const model = makeModel("a + b;\n");
    const provider = await makeProvider(model, ide);
    const text = FILES["file:///ws/fn.ts"] + uniq();
    const pos = posOf(text, "const sum = ");
    const first = await one(provider, input("file:///ws/fn.ts", pos, text), {
      force: false,
    });
    const again = await one(provider, input("file:///ws/fn.ts", pos, text), {
      force: false,
    });
    const before = model.requests();
    const forced = await one(provider, input("file:///ws/fn.ts", pos, text), {
      force: true,
    });
    results["cacheAndForce"] = {
      firstMs: +first.ms.toFixed(1),
      repeatedRequestMs: +again.ms.toFixed(1),
      repeatedWasCacheHit: !!again.outcome?.cacheHit,
      forcedMs: +forced.ms.toFixed(1),
      forcedWasCacheHit: !!forced.outcome?.cacheHit,
      forcedReachedModel: model.requests() - before === 1,
    };
    provider.cancel();
  }, 30_000);

  it("write results", () => {
    const outFile = process.env.AC_BENCH_OUT;
    if (outFile) fs.writeFileSync(outFile, JSON.stringify(results, null, 1));
    console.log(JSON.stringify(results, null, 1));
  });
});
