/**
 * See run.ts. Starts one process for each cold run and prints median and spread.
 * `--keep x.jsonl` adds the numbers of each process to a file, for compare.mjs.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const core = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i < 0 ? d : process.argv[i + 1];
};
const runs = Number(arg("runs", "5"));
const large = arg("large");
const require = createRequire(path.join(core, "package.json"));
const { build, stop } = require("esbuild");
const dir = path.join(core, "bench/tools/.run");
const out = path.join(dir, "run.cjs");
fs.mkdirSync(dir, { recursive: true });
// jsdom looks for it next to itself, as in the package of the extension
fs.writeFileSync(path.join(dir, "xhr-sync-worker.js"), "");
fs.copyFileSync(
  path.join(core, "node_modules/web-tree-sitter/tree-sitter.wasm"),
  path.join(dir, "tree-sitter.wasm"),
);
await build({
  entryPoints: [path.join(core, "bench/tools/run.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: out,
  external: [
    "sqlite3",
    "pg-native",
    "vscode",
    "esbuild",
    "./xhr-sync-worker.js",
    "vectordb",
    "@lancedb/lancedb",
    "onnxruntime-node",
    "canvas",
  ],
  loader: { ".node": "file" },
  logLevel: "error",
  define: { "import.meta.url": "__importMetaUrl" },
  banner: {
    js: 'const __importMetaUrl = require("url").pathToFileURL(__filename).href;',
  },
});
await stop();
const quantile = (l, q) => {
  const s = [...l].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))];
};
const result = {};
for (const mode of [...(large ? ["large"] : []), "data"]) {
  const all = [];
  for (let i = 0; i < runs; i++) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bench-home-"));
    const r = spawnSync(
      process.execPath,
      ["--expose-gc", out, mode, large ?? "-"],
      {
        cwd: core,
        env: { ...process.env, NODE_ENV: "test", CONTINUE_GLOBAL_DIR: home },
        encoding: "utf8",
        maxBuffer: 1e9,
      },
    );
    const line = r.stdout.split("\n").find((l) => l.startsWith("@@"));
    if (!line) {
      console.error(r.stderr.slice(-3000));
      process.exit(1);
    }
    all.push(JSON.parse(line.slice(2)));
    if (arg("keep"))
      fs.appendFileSync(
        arg("keep"),
        `${JSON.stringify({ mode, ...all.at(-1) })}\n`,
      );
    fs.rmSync(home, { recursive: true, force: true });
  }
  result[mode] = {
    heapMB:
      quantile(
        all.map((r) => r.heap),
        0.5,
      ) / 1e6,
    rssMB:
      quantile(
        all.map((r) => r.rss),
        0.5,
      ) / 1e6,
    cases: all[0].out.map((c, k) => {
      const cold = all.map((r) => r.out[k].cold);
      const warm = all.flatMap((r) => r.out[k].warm);
      return {
        name: c.name,
        chars: c.chars,
        cold: quantile(cold, 0.5),
        coldMin: Math.min(...cold),
        coldMax: Math.max(...cold),
        blocked: quantile(
          all.map((r) => r.out[k].blocked),
          0.5,
        ),
        warm: quantile(warm, 0.5),
        warm90: quantile(warm, 0.9),
        warm95: quantile(warm, 0.95),
      };
    }),
  };
}
fs.rmSync(dir, { recursive: true, force: true });
if (arg("out")) fs.writeFileSync(arg("out"), JSON.stringify(result, null, 1));
const f = (n) => (n < 10 ? n.toFixed(1) : Math.round(n).toString());
for (const [mode, r] of Object.entries(result)) {
  console.log(
    `\n${mode}: ${runs} processes, heap ${Math.round(r.heapMB)} MB, resident ${Math.round(r.rssMB)} MB\n| case | cold, median (min–max) ms | blocks for, ms | warm, median ms | p90 | p95 | characters |\n|---|---|---|---|---|---|---|`,
  );
  for (const c of r.cases)
    console.log(
      `| ${c.name} | ${f(c.cold)} (${f(c.coldMin)}–${f(c.coldMax)}) | ${f(c.blocked)} | ${f(c.warm)} | ${f(c.warm90)} | ${f(c.warm95)} | ${c.chars} |`,
    );
}
