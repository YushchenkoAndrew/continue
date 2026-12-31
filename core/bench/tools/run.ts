/**
 * How long the tools take, without a model: each of them through the same two steps as in the chat
 * (checkCall, runCall), on a small and a large project. One process is one cold run: what it does first
 * is cold, what follows is warm. bench.mjs starts several of them and puts the numbers together.
 *
 *   node bench/tools/bench.mjs --large /path/to/a/clone [--runs 5] [--out result.json]
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { DatabaseManager } from "../../database/manager";
import { runSql } from "../../database/testShop";
import { checkCall, runCall } from "../../tools/approval/boundary";
import {
  setWorkspaceWatched,
  workspaceChanged,
} from "../../util/workspaceVersion";
import * as versions from "../../util/workspaceVersion";
import { walkDirCache } from "../../indexing/walkDir";
import { allTools, worldIde, writeWorld } from "../../tools/reliability/world";

type Case = [name: string, tool: string, args: Record<string, unknown>];
const [, , mode, target, warm = "8"] = process.argv;

const LARGE: Case[] = [
  [
    "read a file",
    "read_file",
    { filepath: "core/core.ts", startLine: 1, endLine: 200 },
  ],
  ["outline", "file_outline", { filepath: "core/core.ts" }],
  [
    "read a symbol",
    "read_symbol",
    { filepath: "core/llm/index.ts", symbol: "BaseLLM.streamChat" },
  ],
  ["grep, few hits", "grep_search", { query: "cancelVerification" }],
  ["grep, many hits", "grep_search", { query: "import .* from" }],
  ["glob", "file_glob_search", { pattern: "**/*.vitest.ts" }],
  ["list a folder", "ls", { dirPath: "core/tools", recursive: true }],
  ["project map", "project_map", {}],
  ["dependency graph", "dependency_graph", { target: "core/util/errors.ts" }],
  [
    "prepare context",
    "prepare_context",
    { task: "The approval card of a terminal command shows the wrong folder" },
  ],
  ["codebase search", "codebase", { query: "where are tool calls cancelled" }],
  ["find tests", "find_tests", { files: ["core/tools/toolArgs.ts"] }],
  [
    "trace a feature",
    "project_inspect",
    { what: "feature", name: "autocomplete" },
  ],
  ["environment variables", "project_inspect", { what: "environment" }],
  [
    "untested files",
    "project_inspect",
    { what: "untested", name: "core/util" },
  ],
  ["duplicate files", "file_inspect", { what: "duplicates" }],
  ["git status", "git_status", {}],
  ["git log", "git_log", { limit: 30 }],
  ["git log of a file", "git_file_history", { path: "core/core.ts" }],
  ["git show", "git_show", {}],
  [
    "git blame",
    "git_blame",
    { path: "core/core.ts", start_line: 100, end_line: 160 },
  ],
  ["git search", "git_search_commits", { query: "cancel" }],
  ["explain changes", "git_inspect", { what: "changes" }],
  [
    "trace a function",
    "git_inspect",
    { what: "trace", path: "core/tools/toolArgs.ts", symbol: "checkArgs" },
  ],
  ["find a capability", "find_capabilities", { query: "is a port free" }],
];
const DATA: Case[] = [
  ["database overview", "db_inspect", { what: "overview" }],
  ["one table", "db_inspect", { what: "table", table: "t150" }],
  ["schematic", "db_schematic", { task: "orders of a customer" }],
  ["map models", "db_project", { what: "map" }],
  [
    "query, 200 rows",
    "db_query",
    { sql: "SELECT * FROM events ORDER BY id", limit: 200 },
  ],
  [
    "query, grouped",
    "db_query",
    {
      sql: "SELECT kind, count(*) AS n, sum(value) AS total FROM events GROUP BY kind",
    },
  ],
  ["read a CSV of 200,000 rows", "data_inspect", { source: "data/big.csv" }],
  ["summary", "data_analyze", { source: "data/big.csv", operation: "summary" }],
  [
    "group by",
    "data_query",
    {
      sql: "SELECT kind, avg(value) AS v FROM b GROUP BY 1",
      sources: { b: "data/big.csv" },
    },
  ],
  [
    "chart",
    "data_chart",
    { type: "histogram", source: "data/big.csv", x: "value" },
  ],
];

async function main() {
  const began = performance.now();
  let dir = target;
  if (mode === "data") {
    dir = path.join(
      fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bench-"))),
      "repo",
    );
    fs.mkdirSync(dir);
    await writeWorld(dir);
    let r = 7;
    const next = () => (r = (r * 48271) % 2147483647);
    fs.writeFileSync(
      path.join(dir, "data/big.csv"),
      `id,kind,value,day\n${Array.from({ length: 200_000 }, (_, i) => `${i},k${next() % 12},${(next() % 10000) / 100},2026-${String(1 + (i % 12)).padStart(2, "0")}-01`).join("\n")}\n`,
    );
    await runSql(path.join(dir, "data/shop.db"), [
      ...Array.from(
        { length: 200 },
        (_, i) =>
          `CREATE TABLE t${i} (id INTEGER PRIMARY KEY, name TEXT, t_id INTEGER ${i ? `REFERENCES t${i - 1}(id)` : ""}, a TEXT, b TEXT, c NUMERIC)`,
      ),
      "CREATE TABLE events (id INTEGER PRIMARY KEY, kind TEXT, value NUMERIC)",
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200000) INSERT INTO events SELECT i, 'k' || (i % 9), i % 1000 FROM n",
    ]);
  }
  // as in the editor, which reports what changes on the disk
  setWorkspaceWatched(true);
  (versions as any).watcherReported?.();
  const ide = worldIde(dir);
  const tools = await allTools(ide);
  if (mode === "data") {
    const m = DatabaseManager.getInstance();
    const p = await m.save(ide, {
      name: "shop",
      kind: "sqlite",
      file: path.join(dir, "data/shop.db"),
      access: "read",
    } as any);
    await m.connect(ide, p.id);
  }
  const config: any = {
    tools,
    rules: [],
    selectedModelByRole: { chat: { contextLength: 65536 } },
  };
  let n = 0;
  const call = async ([, name, args]: Case) => {
    const tool = tools.find((t) => t.function.name === name)!;
    const id = `b${++n}`;
    const t = performance.now();
    await checkCall(tool, args, ide, id);
    const r: any = await runCall(
      tool,
      {
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
      { ide, config, tool, toolCallId: id, fetch, llm: {} } as any,
      { auto: true } as any,
    );
    const ms = performance.now() - t;
    const text = (r.contextItems ?? []).map((i: any) => i.content).join("\n");
    if (r.errorMessage !== undefined)
      throw new Error(`${name}: ${r.errorMessage}`);
    return { ms, chars: text.length };
  };
  const setup = performance.now() - began;
  /** Longest time that nothing else could run: the editor's other extensions share this thread. */
  let blocked = 0;
  let last = performance.now();
  const beat = setInterval(() => {
    const now = performance.now();
    blocked = Math.max(blocked, now - last - 5);
    last = now;
  }, 5);
  const out: any[] = [];
  for (const c of mode === "data" ? DATA : LARGE) {
    await new Promise((r) => setTimeout(r, 20));
    blocked = 0;
    last = performance.now();
    const first = await call(c);
    await new Promise((r) => setTimeout(r, 12));
    const firstBlocked = blocked;
    const times: number[] = [];
    for (let i = 0; i < Number(warm); i++) times.push((await call(c)).ms);
    out.push({
      name: c[0],
      cold: first.ms,
      blocked: firstBlocked,
      warm: times,
      chars: first.chars,
    });
  }
  if (mode !== "data") {
    // a model thinks between two calls: what the first call after a while costs, and the first after an edit
    const graph = LARGE.find(([c]) => c === "dependency graph")!;
    const again = async (name: string, before: () => Promise<void>) => {
      const times: number[] = [];
      for (let i = 0; i < 4; i++) {
        await before();
        times.push((await call(graph)).ms);
      }
      out.push({
        name,
        cold: times[0],
        blocked: 0,
        warm: times.slice(1),
        chars: 0,
      });
    };
    await again(
      "dependency graph, 6 s later",
      () => new Promise((r) => setTimeout(r, 5200)),
    );
    const file = path.join(dir, "core/util/errors.ts");
    const text = fs.readFileSync(file, "utf8");
    await again("dependency graph, after a file was saved", async () => {
      await new Promise((r) => setTimeout(r, 5200));
      fs.writeFileSync(file, `${text}// ${Math.random()}\n`);
      // what core does when the editor says that a file was saved, in the version that is measured
      workspaceChanged([`file://${file}`], false);
      const cache = walkDirCache as any;
      if (cache.saved) cache.saved(`file://${file}`);
      else cache.invalidate();
    });
    fs.writeFileSync(file, text);
    // several reads in one answer
    const files = fs
      .readdirSync(path.join(dir, "core/util"))
      .filter((f) => /^[a-m].*\.ts$/.test(f))
      .slice(0, 8);
    const eight = async () => {
      const t = performance.now();
      await Promise.all(
        files.map((f) =>
          call([
            "",
            "read_file",
            { filepath: `core/util/${f}`, startLine: 1, endLine: 80 },
          ]),
        ),
      );
      return performance.now() - t;
    };
    const first = await eight();
    out.push({
      name: "8 files in one answer",
      cold: first,
      blocked: 0,
      warm: [await eight(), await eight(), await eight()],
      chars: 0,
    });
  }
  clearInterval(beat);
  const g = (globalThis as any).gc;
  g?.();
  process.stdout.write(
    `\n@@${JSON.stringify({ setup, out, rss: process.memoryUsage().rss, heap: process.memoryUsage().heapUsed })}\n`,
  );
  if (mode === "data")
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  process.exit(0);
}
void main().catch((e) => {
  console.error(e);
  process.exit(1);
});
