#!/usr/bin/env node
/**
 * Measures autocomplete requests against a running llama.cpp server or router. No dependencies.
 *
 * It replays typing a few lines of a real source file and, for every pause, sends the request the
 * extension would send. Reported from the server's own `timings`: tokens reprocessed and taken
 * from cache, prompt time, generation speed; measured here: time to first chunk and total time.
 * Nothing leaves the machine the server runs on, and nothing is written except the --out file
 * (numbers only, no source code).
 *
 *   node scripts/llm-bench.mjs --file core/autocomplete/CompletionProvider.ts
 *   node scripts/llm-bench.mjs --file src/app.ts --base http://localhost:11434 \
 *        --model qwen2.5-coder:7b --steps 40 --out bench.json
 */
import fs from "node:fs";
import path from "node:path";

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .join("\u0000")
    .split("--")
    .filter(Boolean)
    .map((part) => {
      const [key, ...rest] = part.split("\u0000").filter(Boolean);
      return [key, rest.join(" ") || "true"];
    }),
);

const BASE = (args.base ?? "http://localhost:11434")
  .replace(/\/+$/, "")
  .replace(/\/v1$/, "");
const MODEL = args.model ?? "qwen2.5-coder:7b";
const STEPS = Number(args.steps ?? 40);
const CHARS_PER_STEP = Number(args.chars ?? 12);
const MAX_PROMPT = Number(args["max-prompt-tokens"] ?? 1024);
const PREFIX_SHARE = Number(args["prefix-share"] ?? 0.3);
const SUFFIX_SHARE = Number(args["suffix-share"] ?? 0.2);
const N_PREDICT = Number(args["n-predict"] ?? 48);
const WINDOW_STEP = Number(args["window-step"] ?? 8);
const REUSE = Number(args.reuse ?? 64);

if (!args.file) {
  console.error("usage: node scripts/llm-bench.mjs --file <source file>");
  process.exit(2);
}

async function post(route, body) {
  const response = await fetch(BASE + route, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 300);
    throw new Error(`${route}: HTTP ${response.status} ${detail}`);
  }
  return response;
}

const tokenCache = new Map();
async function tokens(text) {
  if (!tokenCache.has(text)) {
    const response = await post("/tokenize", { model: MODEL, content: text });
    tokenCache.set(text, (await response.json()).tokens.length);
  }
  return tokenCache.get(text);
}

/** Whole lines from the end (or start) of `text` that fit into `budget` tokens. */
async function window(text, budget, keep, step) {
  const lines = text.split("\n");
  const order = lines.map((_, i) =>
    keep === "end" ? lines.length - 1 - i : i,
  );
  let used = 0;
  let count = 0;
  for (const i of order) {
    const cost = (await tokens(lines[i] + "\n")) || 1;
    if (used + cost > budget && count > 0) break;
    used += cost;
    count++;
  }
  if (keep === "start") return lines.slice(0, count).join("\n");
  let start = lines.length - count;
  // a stable window starts on a multiple of `step`, so typing new lines does not move it
  if (step > 1 && start > 0) {
    start = Math.min(Math.ceil(start / step) * step, lines.length - 1);
  }
  return lines.slice(start).join("\n");
}

async function readStream(response) {
  const started = performance.now();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let firstChunkMs;
  let timings;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let at;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (!line.startsWith("data:") || line.endsWith("[DONE]")) continue;
      const event = JSON.parse(line.slice(5));
      if (event.error) throw new Error(event.error.message);
      const text = event.content ?? event.choices?.[0]?.text;
      if (text && firstChunkMs === undefined) {
        firstChunkMs = performance.now() - started;
      }
      if (event.timings) timings = event.timings;
    }
  }
  return { firstChunkMs, readMs: performance.now() - started, timings };
}

// ---- the file being "typed" -------------------------------------------------------------

const file = path.resolve(args.file);
const source = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
const lineStart = (() => {
  const lines = source.split("\n");
  const at = Math.floor(lines.length * Number(args.at ?? 0.7));
  return lines.slice(0, at).join("\n").length + 1;
})();
const typed = source.slice(lineStart, lineStart + STEPS * CHARS_PER_STEP);
const before = source.slice(0, lineStart);
const after = source.slice(lineStart + typed.length);

const extra = fs
  .readdirSync(path.dirname(file))
  .filter(
    (name) =>
      name !== path.basename(file) && path.extname(name) === path.extname(file),
  )
  .sort()
  .slice(0, 2)
  .map((name) => ({
    filename: name,
    text: fs
      .readFileSync(path.join(path.dirname(file), name), "utf8")
      .split("\n")
      .slice(0, 25)
      .join("\n"),
  }));

function fimPrompt(prefix, suffix, snippets) {
  const fim = `<|fim_prefix|>${prefix}<|fim_suffix|>${suffix}<|fim_middle|>`;
  const files = snippets
    .map((s) => `<|file_sep|>${s.filename}\n${s.text}`)
    .join("\n");
  return `<|repo_name|>workspace\n${files}\n<|file_sep|>${path.basename(file)}\n${fim}`;
}

const SCENARIOS = [
  { name: "completions, window moves by line (old)", step: 1 },
  { name: "completions, stable window", step: WINDOW_STEP },
  {
    name: "completions, window moves by line + cache reuse",
    step: 1,
    reuse: REUSE,
  },
  {
    name: "completions, stable window + cache reuse",
    step: WINDOW_STEP,
    reuse: REUSE,
  },
  {
    name: "completions, stable window, changing context first",
    step: WINDOW_STEP,
    volatile: "first",
  },
  {
    name: "completions, stable window, changing context last",
    step: WINDOW_STEP,
    volatile: "last",
  },
  { name: "infill, stable window", step: WINDOW_STEP, infill: true },
];

function percentile(values, p) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const at = Math.max(0, Math.ceil((p / 100) * sorted.length) - 1);
  return +sorted[Math.min(at, sorted.length - 1)].toFixed(1);
}

async function run(scenario) {
  // The server keeps earlier prompts (in the slot and in its RAM cache), so every scenario gets
  // its own first context line: no scenario can start from another one's cache.
  const marker = `// run ${Math.random().toString(36).slice(2)}`;
  const context = [{ filename: "bench.txt", text: marker }, ...extra];
  const rows = [];
  for (let step = 1; step <= STEPS; step++) {
    const text = typed.slice(0, step * CHARS_PER_STEP);
    if (!text) break;
    const prefix = await window(
      before + text,
      MAX_PROMPT * PREFIX_SHARE,
      "end",
      scenario.step,
    );
    const suffix = await window(after, MAX_PROMPT * SUFFIX_SHARE, "start", 1);
    // something like a "recently edited" snippet, different for every request
    const changing = {
      filename: "recent.txt",
      text: `// edited ${step}\n${text.slice(-80)}`,
    };
    const snippets =
      scenario.volatile === "first"
        ? [context[0], changing, ...context.slice(1)]
        : scenario.volatile === "last"
          ? [...context, changing]
          : context;
    const common = {
      model: MODEL,
      temperature: 0.01,
      stream: true,
      cache_prompt: true,
      ...(scenario.reuse ? { n_cache_reuse: scenario.reuse } : {}),
    };
    const response = scenario.infill
      ? await post("/infill", {
          ...common,
          n_predict: N_PREDICT,
          input_prefix: prefix,
          input_suffix: suffix,
          input_extra: snippets,
        })
      : await post("/v1/completions", {
          ...common,
          max_tokens: N_PREDICT,
          prompt: fimPrompt(prefix, suffix, snippets),
        });
    const { firstChunkMs, readMs, timings } = await readStream(response);
    rows.push({
      reprocessed: timings?.prompt_n,
      cached: timings?.cache_n,
      promptMs: timings?.prompt_ms,
      tokensPerSecond: timings?.predicted_per_second,
      firstChunkMs,
      totalMs: readMs,
    });
  }
  const measured = rows.slice(1); // the first request is the cold one
  const column = (key) => measured.map((r) => r[key]);
  const sum = (key) => column(key).reduce((a, b) => a + (b ?? 0), 0);
  const reprocessed = sum("reprocessed");
  const cached = sum("cached");
  return {
    scenario: scenario.name,
    requests: measured.length,
    cold: rows[0],
    reprocessedTokens: {
      median: percentile(column("reprocessed"), 50),
      p95: percentile(column("reprocessed"), 95),
      total: reprocessed,
    },
    cacheHitPercent:
      reprocessed + cached
        ? +((100 * cached) / (reprocessed + cached)).toFixed(1)
        : null,
    firstChunkMs: {
      median: percentile(column("firstChunkMs"), 50),
      p95: percentile(column("firstChunkMs"), 95),
    },
    totalMs: {
      median: percentile(column("totalMs"), 50),
      p95: percentile(column("totalMs"), 95),
    },
    promptMs: { median: percentile(column("promptMs"), 50) },
    tokensPerSecond: { median: percentile(column("tokensPerSecond"), 50) },
  };
}

const results = [];
for (const scenario of SCENARIOS) {
  try {
    results.push(await run(scenario));
  } catch (e) {
    results.push({ scenario: scenario.name, error: String(e.message ?? e) });
  }
}

console.table(
  results.map((r) =>
    r.error
      ? { scenario: r.scenario, error: r.error }
      : {
          scenario: r.scenario,
          "reprocessed p50": r.reprocessedTokens.median,
          "reprocessed p95": r.reprocessedTokens.p95,
          "cache hit %": r.cacheHitPercent,
          "first chunk p50 ms": r.firstChunkMs.median,
          "first chunk p95 ms": r.firstChunkMs.p95,
          "total p50 ms": r.totalMs.median,
          "tok/s": r.tokensPerSecond.median,
        },
  ),
);

if (args.out) {
  fs.writeFileSync(
    args.out,
    JSON.stringify(
      {
        when: new Date().toISOString(),
        model: MODEL,
        steps: STEPS,
        charsPerStep: CHARS_PER_STEP,
        maxPromptTokens: MAX_PROMPT,
        windowStep: WINDOW_STEP,
        cacheReuse: REUSE,
        results,
      },
      null,
      2,
    ),
  );
}
