#!/usr/bin/env node
/**
 * How well a model finds and uses what is in its context: by how full the context is, by where in it the
 * evidence is, and by what kind of question it is. For the model you really use, on the server it
 * really runs on (llama.cpp, also as a router):
 *
 *   node scripts/context-quality.mjs --url http://localhost:11434 --model "<name in /v1/models>"
 *
 *   --sizes 16384,49152,81920   tokens of the prompt; by default 25, 50, 75 and 90 % of the context
 *   --positions start,middle,end
 *   --repeat 1                  runs of each, with other names and values
 *   --think                     lets it think first (slower; by default it answers at once)
 *   --out results.jsonl         one line for every question: numbers only, no text
 *
 * The text is made up: functions as in a project, no file of yours is read, nothing leaves the machine
 * the server runs on. Four questions are asked of every text one after the other, so the server reads
 * a text once. Nothing is started, stopped or configured.
 *
 *   literal     the question uses the word that is in the code
 *   meaning     it does not: "how long until a session ends" for `idleCutoffSeconds`
 *   distractors three functions look alike, one is for the case that is asked for
 *   two steps   a value is a name that is explained somewhere else
 */
import * as fs from "node:fs";
import { pathToFileURL } from "node:url";

const POSITIONS = { start: 0.05, middle: 0.5, end: 0.95 };

/** The same numbers for the same seed. */
export function random(seed) {
  let x = seed >>> 0 || 1;
  return () => {
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

const NOUNS =
  "ledger parcel ticket invoice basket carrier depot voucher coupon route pallet shelf refund tariff badge roster".split(
    " ",
  );
const VERBS =
  "merge split sort check pack load trim scan mark count group match".split(
    " ",
  );
const up = (s) => s[0].toUpperCase() + s.slice(1);

/** A function like many others, about 60 tokens. */
export function filler(n, next) {
  const noun = NOUNS[Math.floor(next() * NOUNS.length)];
  const verb = VERBS[Math.floor(next() * VERBS.length)];
  const k = Math.floor(next() * 90) + 10;
  return `// src/${noun}/${verb}${n}.ts\nexport function ${verb}${up(noun)}${n}(items: ${up(noun)}[]): number {\n  const open = items.filter((item) => item.weight > ${k});\n  return open.reduce((sum, item) => sum + item.weight, ${k % 7});\n}\n`;
}

/** The four pieces of evidence, with the questions about them. */
export function evidence(next) {
  const num = (from, to) => from + Math.floor(next() * (to - from));
  const batch = num(1000, 9999);
  const idle = num(1000, 9999);
  const limits = [num(1000, 3999), num(4000, 6999), num(7000, 9999)];
  const port = num(20000, 60000);
  const profile = `profile${num(100, 999)}`;
  return [
    {
      kind: "literal",
      code: [
        `// src/export/batch.ts\nexport const EXPORT_BATCH_SIZE = ${batch};\n`,
      ],
      question: "What is the value of EXPORT_BATCH_SIZE?",
      answer: String(batch),
    },
    {
      kind: "meaning",
      code: [
        `// src/auth/gate.ts\nexport const gate = {\n  // a visitor who does nothing is let go after this\n  idleCutoffSeconds: ${idle},\n};\n`,
      ],
      question:
        "After how many seconds without activity is somebody logged out automatically?",
      answer: String(idle),
    },
    {
      kind: "distractors",
      code: ["retail", "wholesale", "partner"].map(
        (c, i) =>
          `// src/limits/${c}.ts\nexport function ${c}OrderLimit(): number {\n  return ${limits[i]}; // most lines in one order\n}\n`,
      ),
      question: "How many lines may one order of a wholesale customer have?",
      answer: String(limits[1]),
    },
    {
      kind: "two steps",
      code: [
        `// src/deploy/active.ts\nexport const activeProfile = "${profile}";\n`,
        `// src/deploy/profiles.ts\nexport const profiles = {\n  profile${num(10, 99)}: { port: ${num(2000, 9999)} },\n  ${profile}: { port: ${port} },\n  profile${num(1000, 1999)}: { port: ${num(10000, 19999)} },\n};\n`,
      ],
      question: "Which port does the active deploy profile use?",
      answer: String(port),
    },
  ];
}

/** Right when the last number that is written is the one asked for. */
export function isRight(text, answer) {
  const said = String(text ?? "")
    .replace(/<think>[\s\S]*?(<\/think>|$)/g, " ")
    .replace(/(\d)[,_](?=\d{3}\b)/g, "$1");
  return said.match(/\d{3,}/g)?.at(-1) === answer;
}

/** A text of about `chars` characters with the evidence around `position` (0 to 1). */
export function compose(chars, position, facts, next) {
  const blocks = [];
  let size = facts.flatMap((f) => f.code).join("\n").length;
  for (let n = 0; size < chars; n++) {
    const b = filler(n, next);
    blocks.push(b);
    size += b.length + 1;
  }
  // near each other, but not side by side
  const own = facts.flatMap((f) => f.code);
  const at = Math.round(blocks.length * position) - own.length;
  own.forEach((code, i) => {
    const where = Math.min(Math.max(at + i * 3, 0), blocks.length);
    blocks.splice(where, 0, code);
  });
  return blocks.join("\n");
}

const RULES =
  "You are given source code. Answer the question from the code only. Answer with the number alone.";

async function json(url, body) {
  const res = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json" },
    body: body && JSON.stringify(body),
    // reading a long text can take minutes
    signal: AbortSignal.timeout(30 * 60_000),
  });
  if (!res.ok)
    throw new Error(
      `${new URL(url).pathname}: ${res.status} ${(await res.text()).slice(0, 200)}`,
    );
  return res.json();
}

/** What the server has for one conversation. */
async function contextOf(url, model) {
  try {
    const props = await json(
      `${url}/props?model=${encodeURIComponent(model ?? "")}`,
    );
    const has = props.default_generation_settings?.n_ctx;
    if (has) return has;
  } catch {
    /* a router says it with its models */
  }
  try {
    const { data = [] } = await json(`${url}/models`);
    const args = data.find((m) => m.id === model)?.status?.args ?? [];
    const of = (...names) =>
      Number(args[args.findLastIndex((a) => names.includes(a)) + 1]) ||
      undefined;
    const all = of("-c", "--ctx-size");
    return all && Math.floor(all / (of("-np", "--parallel") ?? 1));
  } catch {
    return undefined;
  }
}

export async function run(o, log = console.log) {
  const url = o.url.replace(/\/+(v1\/?)?$/, "");
  const context = await contextOf(url, o.model);
  const sizes =
    o.sizes ??
    (context
      ? [0.25, 0.5, 0.75, 0.9].map((s) => Math.floor(context * s))
      : [8192, 16384, 32768]);
  const room = o.think ? 4096 : 64;
  const count = async (content) =>
    (await json(`${url}/tokenize`, { content, model: o.model })).tokens.length;
  const results = [];
  log(
    `${o.model ?? "the model of the server"}, context ${context ?? "unknown"}; prompts of ${sizes.join(", ")} tokens`,
  );
  for (const size of sizes) {
    if (context && size + room > context) {
      log(`${size}: left out, it does not fit with the answer`);
      continue;
    }
    for (const position of o.positions) {
      for (let r = 0; r < o.repeat; r++) {
        const next = random(size * 31 + r * 7919 + 17);
        const facts = evidence(next);
        const seed = Math.floor(next() * 1e9);
        const text = (chars) =>
          compose(chars, POSITIONS[position], facts, random(seed));
        // by what the tokenizer of the model says, not by an estimate
        const sample = text(20_000);
        const perToken = sample.length / (await count(sample));
        const body = text(Math.floor((size - 150) * perToken));
        for (const f of facts) {
          const started = Date.now();
          const res = await json(`${url}/v1/chat/completions`, {
            model: o.model,
            temperature: 0,
            max_tokens: room,
            cache_prompt: true,
            chat_template_kwargs: { enable_thinking: !!o.think },
            messages: [
              { role: "system", content: RULES },
              { role: "user", content: `${body}\n\nQuestion: ${f.question}` },
            ],
          });
          const m = res.choices?.[0]?.message ?? {};
          const row = {
            size,
            position,
            kind: f.kind,
            run: r,
            right: isRight(m.content, f.answer),
            cutOff: res.choices?.[0]?.finish_reason === "length",
            promptTokens: res.usage?.prompt_tokens,
            cachedTokens:
              res.usage?.prompt_tokens_details?.cached_tokens ??
              res.timings?.cache_n,
            ms: Date.now() - started,
          };
          results.push(row);
          if (o.out) fs.appendFileSync(o.out, `${JSON.stringify(row)}\n`);
        }
        const last = results.slice(-facts.length);
        log(
          `${String(last[0].promptTokens ?? size).padStart(7)} ${position.padEnd(6)} ${last.map((x) => `${x.kind} ${x.right ? "right" : x.cutOff ? "cut off" : "WRONG"}`).join(", ")} (${Math.round(last.reduce((n, x) => n + x.ms, 0) / 1000)} s)`,
        );
      }
    }
  }
  log(`\n${summary(results)}`);
  return results;
}

export function summary(results) {
  const share = (rows) =>
    rows.length === 0
      ? "-"
      : `${rows.filter((r) => r.right).length}/${rows.length}`;
  const of = (key) => [...new Set(results.map((r) => r[key]))];
  const table = (key) => [
    ["size", ...of(key)].map((c) => String(c).padEnd(12)).join(""),
    ...of("size").map((s) =>
      [
        s,
        ...of(key).map((v) =>
          share(results.filter((r) => r.size === s && r[key] === v)),
        ),
      ]
        .map((c) => String(c).padEnd(12))
        .join(""),
    ),
  ];
  return [
    "Right answers by position",
    ...table("position"),
    "",
    "Right answers by kind of question",
    ...table("kind"),
  ].join("\n");
}

function options(argv) {
  const o = {
    url: "http://localhost:11434",
    positions: Object.keys(POSITIONS),
    repeat: 1,
  };
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].replace(/^--/, "");
    if (name === "think") o.think = true;
    else if (name === "sizes") o.sizes = argv[++i].split(",").map(Number);
    else if (name === "positions")
      o.positions = argv[++i].split(",").filter((p) => p in POSITIONS);
    else if (name === "repeat") o.repeat = Number(argv[++i]);
    else if (["url", "model", "out"].includes(name)) o[name] = argv[++i];
    else
      throw new Error(`Unknown option ${argv[i]}; see the top of this file.`);
  }
  return o;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  run(options(process.argv.slice(2))).catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
