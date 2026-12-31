/**
 * What reaches the model for the same question: single calls, as it would make them, and a script.
 *   BENCH=1 RG=$(which rg) npx vitest run tools/script/readScript.bench
 * The calls and scripts are written here; whether a model writes such scripts is not measured.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { getBaseToolDefinitions } from "..";
import { contextBudget } from "../../util/contextBudget";
import { viewOf } from "../../util/resultView";
import { taskTargets } from "../../util/relevance";
import { estimateTokens } from "../../util/tokenEstimate";
import { callBuiltInTool } from "../callTool";
import { buildSandboxForTests } from "../custom/testing";
import { grepSearchTool } from "../definitions/grepSearch";
import { corpora, ideFor } from "../projectIndex/bench/corpora";

type Call = [tool: string, args: Record<string, unknown>];
interface Task {
  name: string;
  corpus: "continue" | "monorepo";
  /** Steps one after the other; the calls of a step go together in one answer. */
  steps: Call[][];
  script: string;
  /** Has to be in the answer, and in what the single calls bring. */
  needs: RegExp[];
}
const TASKS: Task[] = [
  {
    name: "who uses a type, by kind of file",
    corpus: "monorepo",
    steps: [
      [["grep_search", { query: "ShipmentEntity" }]],
      [
        [
          "dependency_graph",
          { target: "packages/data/src/shipments/shipment.entity.ts" },
        ],
      ],
    ],
    script: `const hits = await tools.search("ShipmentEntity"); const by = {}; for (const p of new Set(hits.map(h => h.path))) { const k = /spec|factory/.test(p) ? "tests" : /repository|entity/.test(p) ? "data" : "api"; (by[k] ??= []).push(p); } return by;`,
    needs: [
      /shipment\.repository\.ts/,
      /shipment-details\.response\.ts/,
      /shipment\.factory\.ts/,
    ],
  },
  {
    name: "tests and factories of an endpoint",
    corpus: "monorepo",
    steps: [
      [["grep_search", { query: "v1/invoices" }]],
      [
        [
          "find_tests",
          { files: ["apps/api/src/v1/invoices/invoices.service.ts"] },
        ],
      ],
      [
        ["read_file", { filepath: "apps/api/test/invoices.e2e-spec.ts" }],
        ["read_file", { filepath: "packages/testing/src/index.ts" }],
      ],
      [["read_file", { filepath: "packages/testing/src/invoice.factory.ts" }]],
    ],
    script: `const { tests } = await tools.find("e2e test of GET /v1/invoices/:id", 8); const spec = tests.find(t => /e2e-spec/.test(t.path) && /invoice/.test(t.path)).path; const uses = await tools.imports(spec); const made = uses.filter(p => /factory/.test(p)); return { spec, uses, factories: await Promise.all(made.map(async p => ({ p, declares: (await tools.declares(p)).map(d => d.name + ":" + d.line) }))) };`,
    needs: [/invoices\.e2e-spec\.ts/, /invoice\.factory\.ts/, /makeInvoice/],
  },
  {
    name: "chain from the route to the table",
    corpus: "monorepo",
    steps: [
      [
        [
          "read_file",
          { filepath: "apps/api/src/v1/orders/orders.controller.ts" },
        ],
      ],
      [["read_file", { filepath: "apps/api/src/v1/orders/orders.service.ts" }]],
      [
        ["read_file", { filepath: "packages/data/src/index.ts" }],
        [
          "read_file",
          { filepath: "apps/api/src/v1/orders/dto/order-details.response.ts" },
        ],
      ],
      [["read_file", { filepath: "packages/data/src/orders/index.ts" }]],
      [
        [
          "read_file",
          { filepath: "packages/data/src/orders/order.repository.ts" },
        ],
        ["read_file", { filepath: "packages/data/src/orders/order.entity.ts" }],
      ],
    ],
    script: `const seen = {}; let at = ["apps/api/src/v1/orders/orders.controller.ts"]; for (let d = 0; d < 4 && at.length; d++) { const next = []; for (const p of at) { if (seen[p]) continue; const to = (await tools.imports(p)).filter(x => !/index\\.ts$|shared/.test(x)); seen[p] = { declares: (await tools.declares(p)).map(x => x.name + ":" + x.line), imports: to }; next.push(...to); } at = next; } return seen;`,
    needs: [
      /orders\.service\.ts/,
      /order\.repository\.ts/,
      /order\.entity\.ts/,
      /OrderEntity/,
    ],
  },
  {
    name: "where a function is called, outside of tests",
    corpus: "continue",
    steps: [[["grep_search", { query: "estimateTokens\\(" }]]],
    script: `const hits = await tools.search("estimateTokens\\\\(", { limit: 500 }); const by = {}; for (const h of hits) if (!/test|bench/.test(h.path) && !/export function/.test(h.text)) (by[h.path] ??= []).push(h.line); return by;`,
    needs: [/taskExecution\.ts/, /resultView\.ts/],
  },
  {
    name: "exports of a folder that nobody uses",
    corpus: "continue",
    steps: [
      [["ls", { dirPath: "core/tools/approval" }]],
      [
        ["file_outline", { filepath: "core/tools/approval/plan.ts" }],
        ["file_outline", { filepath: "core/tools/approval/registry.ts" }],
        ["file_outline", { filepath: "core/tools/approval/boundary.ts" }],
      ],
      [
        [
          "grep_search",
          { query: "quoteArg|commandLine|maskSecrets|splitSecrets" },
        ],
        ["grep_search", { query: "claimPlan|dropPlan|registerPlan|planFor" }],
      ],
      [["grep_search", { query: "runCall|checkCall" }]],
    ],
    script: `const out = []; for (const f of await tools.files("core/tools/approval/*.ts")) { if (/vitest/.test(f)) continue; for (const d of await tools.declares(f)) { if (!d.exported || !/^[a-z]/.test(d.name)) continue; const used = new Set((await tools.search("\\\\b" + d.name + "\\\\b")).map(h => h.path).filter(p => p !== f && !/vitest|test\\./.test(p))); out.push(d.name + " " + used.size); } } return out;`,
    needs: [/quoteArg/, /runCall/],
  },
  {
    name: "commits that touched a file, with the files next to it",
    corpus: "continue",
    steps: [
      [
        [
          "git_file_history",
          { path: "core/tools/approval/plan.ts", limit: 10 },
        ],
      ],
      [["git_log", { limit: 20 }]],
    ],
    script: `const log = await tools.call("git_file_history", { path: "core/tools/approval/plan.ts", limit: 10 }); return log.split("\\n").filter(l => /^[0-9a-f]{10} /.test(l)).map(l => l.slice(0, 110));`,
    needs: [/[0-9a-f]{10}/],
  },
];

it.skipIf(!process.env.BENCH)(
  "single calls against one script",
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "script-bench-"));
    buildSandboxForTests(path.join(__dirname, "../.."), tmp);
    const roots = Object.fromEntries(
      corpora(["continue", "monorepo"]).map((c) => [c.name, c.root]),
    );
    const tools = [...getBaseToolDefinitions(), grepSearchTool];
    const budget = contextBudget(65_536);
    const rows: string[] = [];
    for (const t of TASKS) {
      const root = roots[t.corpus];
      const ide = {
        ...ideFor(root),
        getFileResults: async (pattern: string) =>
          execFileSync(process.env.RG ?? "rg", ["--files", "-g", pattern], {
            cwd: root,
            encoding: "utf8",
          })
            .trim()
            .split("\n"),
        getSearchResults: async (q: string, max = 100) => {
          try {
            return execFileSync(
              process.env.RG ?? "rg",
              [
                "-i",
                "--heading",
                "--line-number",
                "--color=never",
                "-m",
                String(max),
                "-e",
                q,
                ".",
              ],
              { cwd: root, encoding: "utf8", maxBuffer: 1e8 },
            );
          } catch {
            return "No matches found";
          }
        },
      };
      const extras: any = {
        ide,
        config: {
          tools,
          selectedModelByRole: { chat: { contextLength: 65_536 } },
        },
      };
      let direct = "";
      let tokens = 0;
      const t0 = performance.now();
      for (const [name, args] of t.steps.flat()) {
        const items = await callBuiltInTool(name, args, {
          ...extras,
          tool: tools.find((x) => x.function.name === name),
        });
        const shown = viewOf(name, items, {
          budget: budget.result,
          targets: taskTargets(t.name),
        })
          .items.map((x) => x.content)
          .join("\n");
        direct += `${JSON.stringify(args)}\n${shown}\n`;
        tokens +=
          estimateTokens(shown) + estimateTokens(JSON.stringify(args)) + 20;
      }
      const t1 = performance.now();
      const [item] = await callBuiltInTool(
        "run_read_script",
        { code: t.script },
        {
          ...extras,
          tool: tools.find((x) => x.function.name === "run_read_script"),
        },
      );
      const t2 = performance.now();
      const own = estimateTokens(item.content) + estimateTokens(t.script) + 20;
      for (const n of t.needs)
        expect(item.content, `${t.name}: ${n}`).toMatch(n);
      const found = t.needs.filter((n) => n.test(direct)).length;
      rows.push(
        `${t.name.padEnd(56)} single: ${t.steps.length} requests, ${t.steps.flat().length} calls, ${tokens} tokens (${found}/${t.needs.length} found), ${(t1 - t0).toFixed(0)} ms | script: 1 request, ${own} tokens, ${(t2 - t1).toFixed(0)} ms, ${/\((S.*?not shown)/.exec(item.content)?.[1]}`,
      );
    }
    console.log(`\n${rows.join("\n")}\n`);
    fs.rmSync(tmp, { recursive: true, force: true });
  },
  600_000,
);
