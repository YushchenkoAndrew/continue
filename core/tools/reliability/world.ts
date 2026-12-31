/** For tests and benchmarks: a project on disk with everything the tools look at, and an editor for it. */
import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import type { IDE, Tool } from "../..";
import { runSql } from "../../database/testShop";
import { getBaseToolDefinitions, getConfigDependentToolDefinitions } from "..";
import { BuiltInToolNames as T } from "../builtIn";

export const SECRET = "w0rld-S3cret-77";

const FILES: Record<string, string> = {
  "package.json": `{ "name": "shop", "scripts": { "test": "node -e \\"console.log('ok')\\"" }, "dependencies": { "typeorm": "0.3.20", "pg": "8.11.0" }, "devDependencies": { "jest": "29.7.0" } }\n`,
  "package-lock.json": `{ "packages": { "node_modules/typeorm": { "version": "0.3.20" } } }\n`,
  "tsconfig.json": `{ "compilerOptions": { "strict": true } }\n`,
  "README.md": `# Shop\n\n## Setup\n\nRun it. See [orders](docs/orders.md).\n\n## Tables\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n`,
  "docs/orders.md": `# Orders\n\nBack to [the start](../README.md).\n`,
  "src/orders/order.entity.ts": `import { Column, Entity, ManyToOne, JoinColumn, PrimaryGeneratedColumn } from "typeorm";\nimport { Customer } from "../customers/customer.entity";\n@Entity("orders")\nexport class Order {\n  @PrimaryGeneratedColumn() id: number;\n  @Column() total: number;\n  @Column() status: string;\n  @ManyToOne(() => Customer)\n  @JoinColumn({ name: "customer_id" })\n  customer: Customer;\n}\n`,
  "src/customers/customer.entity.ts": `import { Column, Entity, PrimaryGeneratedColumn } from "typeorm";\n@Entity("customers")\nexport class Customer {\n  @PrimaryGeneratedColumn() id: number;\n  @Column() name: string;\n}\n`,
  "src/orders/orders.service.ts": `import { Order } from "./order.entity";\nimport { round } from "../util/money";\n/** Totals of orders. */\nexport class OrdersService {\n  total(orders: Order[]): number {\n    return round(orders.reduce((n, o) => n + o.total, 0));\n  }\n  find(id: number): Order | undefined {\n    return undefined;\n  }\n}\n`,
  "src/orders/orders.controller.ts": `import { Controller, Get, Param } from "@nestjs/common";\nimport { OrdersService } from "./orders.service";\n@Controller("orders")\nexport class OrdersController {\n  constructor(private readonly orders: OrdersService) {}\n  @Get(":id")\n  one(@Param("id") id: string) {\n    return this.orders.find(Number(id));\n  }\n}\n`,
  "src/util/money.ts": `export function round(n: number): number {\n  return Math.round(n * 100) / 100;\n}\nexport const currency = process.env.SHOP_CURRENCY ?? "EUR";\n`,
  "test/orders.service.spec.ts": `import { OrdersService } from "../src/orders/orders.service";\nit("adds up", () => {\n  expect(new OrdersService().total([])).toBe(0);\n});\n`,
  "openapi.yaml": `openapi: 3.0.3\ninfo: { title: Shop, version: "1" }\npaths:\n  /orders/{id}:\n    get:\n      parameters: [{ name: id, in: path, required: true, schema: { type: string } }]\n      responses: { "200": { description: ok } }\n`,
  "data/visits.csv": `day,channel,visits\n${Array.from({ length: 60 }, (_, i) => `2026-${String(1 + Math.floor(i / 28)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")},${i % 2 ? "web" : "mail"},${100 + ((i * 7) % 40)}`).join("\n")}\n`,
  ".env": `SHOP_CURRENCY=EUR\nAPI_TOKEN=${SECRET}\nDATABASE_PATH=./data/shop.db\n`,
  ".env.local": `DATABASE_PATH=./data/archive.db\n`,
  ".gitignore": `.env*\nnode_modules\n`,
  ".continue/skills/release/SKILL.md": `---\nname: release\ndescription: How to release\n---\nTag it.\n`,
  ".continue/workflows/look.yaml": `name: look\ndescription: Looks at the project\nsteps:\n  - id: src\n    tool: ls\n    args: { dirPath: src }\n`,
  "src/ünïcode файл.ts": `export const привет = "світ 🎉";\r\nexport const second = 2;\r\n`,
  "src/empty.ts": ``,
};

export const gitIn = (dir: string, ...a: string[]) =>
  execFileSync("git", ["-c", "user.name=Ann", "-c", "user.email=ann@x", ...a], {
    cwd: dir,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  }).toString();

/** Writes the project; two commits, and one change that is not committed. */
export async function writeWorld(dir: string) {
  for (const [f, text] of Object.entries(FILES)) {
    const at = path.join(dir, f);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, text);
  }
  fs.writeFileSync(
    path.join(dir, "logo.png"),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 255, 254]),
  );
  await runSql(path.join(dir, "data/shop.db"), [
    "CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL)",
    "CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers(id), total NUMERIC, status TEXT)",
    "INSERT INTO customers VALUES (1,'Ann'),(2,'Bob')",
    "INSERT INTO orders VALUES (1,1,20,'paid'),(2,1,30,'new'),(3,2,50,'paid')",
  ]);
  await runSql(path.join(dir, "data/archive.db"), [
    "CREATE TABLE old_orders (id INTEGER PRIMARY KEY, total NUMERIC)",
  ]);
  gitIn(dir, "init", "-q", "-b", "main");
  gitIn(dir, "add", "-A");
  gitIn(dir, "commit", "-q", "-m", "feat: a shop");
  fs.appendFileSync(path.join(dir, "docs/orders.md"), "\nMore.\n");
  gitIn(dir, "commit", "-q", "-am", "docs: more");
  fs.appendFileSync(
    path.join(dir, "src/util/money.ts"),
    "export const cents = (n: number) => n * 100;\n",
  );
}

const run = promisify(execFile);
/** What the editor does with ripgrep, close enough for the tools (see extensions/vscode/src/util/ripgrep.ts). */
async function rg(dir: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await run("rg", args, {
      cwd: dir,
      maxBuffer: 50_000_000,
    });
    return stdout;
  } catch (e: any) {
    if (e.code === 1) return "";
    throw new Error(String(e.stderr || e.message).slice(0, 500));
  }
}

export function worldIde(dir: string): IDE {
  const at = (u: string) => (u.startsWith("file:") ? fileURLToPath(u) : u);
  const secrets: Record<string, string> = {};
  return {
    getWorkspaceDirs: async () => [pathToFileURL(dir).toString()],
    fileExists: async (u: string) => fs.existsSync(at(u)),
    readFile: async (u: string) => fs.promises.readFile(at(u), "utf8"),
    readRangeInFile: async (u: string, r: any) =>
      fs
        .readFileSync(at(u), "utf8")
        .split("\n")
        .slice(r.start.line, r.end.line + 1)
        .join("\n"),
    writeFile: async (u: string, text: string) => {
      fs.mkdirSync(path.dirname(at(u)), { recursive: true });
      fs.writeFileSync(at(u), text);
    },
    saveFile: async () => {},
    openFile: async () => {},
    getOpenFiles: async () => [],
    getPinnedFiles: async () => [],
    getCurrentFile: async () => ({
      path: pathToFileURL(path.join(dir, "src/util/money.ts")).toString(),
      isUntitled: false,
      contents: fs.readFileSync(path.join(dir, "src/util/money.ts"), "utf8"),
    }),
    listDir: async (u: string) =>
      (await fs.promises.readdir(at(u), { withFileTypes: true })).map((e) => [
        e.name,
        e.isSymbolicLink() ? 64 : e.isDirectory() ? 2 : 1,
      ]),
    getFileStats: async (us: string[]) =>
      Object.fromEntries(
        await Promise.all(
          us.map(async (u) => {
            const s = await fs.promises.stat(at(u)).catch(() => undefined);
            return [u, { size: s?.size ?? 0, lastModified: s?.mtimeMs ?? 0 }];
          }),
        ),
      ),
    getSearchResults: async (q: string, max?: number, numbered?: boolean) => {
      const out = await rg(dir, [
        "-i",
        "--no-config",
        "--color=never",
        "--engine=auto",
        "-C",
        "2",
        "--heading",
        ...(numbered
          ? ["-n", "--max-columns", "400", "--max-columns-preview"]
          : []),
        ...(max ? ["-m", String(max)] : []),
        "-e",
        q,
        ".",
      ]);
      return out || "No matches found.";
    },
    getFileResults: async (pattern: string, max?: number) =>
      (await rg(dir, ["--files", "--no-config", `--iglob=${pattern}`]))
        .split("\n")
        .filter(Boolean)
        .slice(0, max ?? Infinity),
    getProblems: async () => [],
    getGitRootPath: async () => dir,
    getBranch: async () => "main",
    getRepoName: async () => undefined,
    getDiff: async () => [gitIn(dir, "diff")],
    getIdeInfo: async () => ({ remoteName: "local", ideType: "vscode" }),
    getIdeSettings: async () => ({}),
    isWorkspaceRemote: async () => false,
    subprocess: async () => ["", ""],
    // the answer of a language server that has found the place in money.ts
    languageQuery: async () => ({
      supported: true,
      hover: "function round(n: number): number",
      locations: [
        {
          filepath: pathToFileURL(
            path.join(dir, "src/util/money.ts"),
          ).toString(),
          range: {
            start: { line: 0, character: 16 },
            end: { line: 0, character: 21 },
          },
        },
      ],
      calls: [],
    }),
    readSecrets: async (keys: string[]) =>
      Object.fromEntries(
        keys.filter((k) => k in secrets).map((k) => [k, secrets[k]]),
      ),
    writeSecrets: async (s: Record<string, string>) =>
      void Object.assign(secrets, s),
  } as unknown as IDE;
}

export const STYLE = {
  name: "Style",
  rule: "Two spaces.",
  description: "How to format",
  sourceFile: "file:///rules/style.md",
};

export const allTools = async (ide: IDE): Promise<Tool[]> => [
  ...getBaseToolDefinitions(),
  ...(await getConfigDependentToolDefinitions({
    rules: [STYLE],
    enableExperimentalTools: true,
    isSignedIn: false,
    isRemote: false,
    modelName: undefined,
    ide,
  } as any)),
];

const MONEY = "src/util/money.ts";
const SERVICE = "src/orders/orders.service.ts";
type Args = Record<string, unknown>;
/**
 * At least one valid call of every tool. A tool without one fails the contract test: whoever adds a
 * tool says here how it is called, and gets all checks of contract.vitest.ts with that.
 */
export const EXAMPLES: Record<T, Args[]> = {
  [T.ReadFile]: [
    { filepath: MONEY },
    { filepath: "src/ünïcode файл.ts" },
    { filepath: "src/empty.ts" },
    { filepath: SERVICE, startLine: 3, endLine: 5 },
  ],
  [T.ReadFileRange]: [{ filepath: MONEY, startLine: 1, endLine: 2 }],
  [T.FileOutline]: [{ filepath: SERVICE }],
  [T.ReadSymbol]: [{ filepath: SERVICE, symbol: "OrdersService.total" }],
  [T.CodebaseTool]: [{ query: "total of the orders" }],
  [T.FileGlobSearch]: [{ pattern: "**/*.entity.ts" }],
  [T.LSTool]: [{}, { dirPath: "src", recursive: true }],
  [T.ReadCurrentlyOpenFile]: [{}],
  [T.ViewDiff]: [{}],
  [T.FindDefinition]: [{ filepath: SERVICE, symbol: "round" }],
  [T.FindReferences]: [{ filepath: MONEY, symbol: "round" }],
  [T.GetTypeDefinition]: [{ filepath: SERVICE, symbol: "Order" }],
  [T.GetImplementations]: [{ filepath: SERVICE, symbol: "OrdersService" }],
  [T.GetHoverInfo]: [{ filepath: SERVICE, symbol: "round" }],
  [T.GetCallHierarchy]: [{ filepath: MONEY, symbol: "round" }],
  [T.ProjectMap]: [{}, { path: "src" }],
  [T.DependencyGraph]: [{ target: MONEY }],
  [T.PrepareContext]: [{ task: "Fix the total of the orders" }],
  [T.MultiEdit]: [
    { filepath: MONEY, edits: [{ old_string: '"EUR"', new_string: '"USD"' }] },
  ],
  [T.ReplaceLines]: [
    {
      filepath: MONEY,
      startLine: 1,
      endLine: 1,
      newText: "export function round(n: number) {",
    },
  ],
  [T.InsertLines]: [{ filepath: MONEY, afterLine: 0, newText: "// money" }],
  [T.ApplyPatch]: [
    {
      patch: `*** Begin Patch\n*** Update File: ${MONEY}\n@@\n-  return Math.round(n * 100) / 100;\n+  return Math.round(n * 1000) / 1000;\n*** End Patch`,
    },
  ],
  [T.RenameSymbol]: [{ filepath: MONEY, symbol: "round", newName: "roundTo" }],
  [T.CreateNewFile]: [{ filepath: "src/new.ts", contents: "export {};\n" }],
  [T.EditExistingFile]: [
    {
      filepath: MONEY,
      changes: "// ... existing code ...\nexport const x = 1;",
    },
  ],
  [T.SingleFindAndReplace]: [
    { filepath: MONEY, old_string: '"EUR"', new_string: '"USD"' },
  ],
  [T.WebSearch]: [{ query: "typeorm relations" }],
  [T.FetchUrl]: [{ url: "https://docs.example.com/page" }],
  [T.FetchUrlContent]: [{ url: "https://docs.example.com/page" }],
  [T.Research]: [
    {
      question: "How do relations work in typeorm?",
      queries: ["typeorm relations"],
    },
  ],
  [T.DbConnect]: [{}, { connection: "shop" }],
  [T.DbFindConfig]: [{}],
  [T.DbUseConfig]: [{ config: ".env.local:DATABASE_PATH" }],
  [T.DbInspect]: [
    { what: "overview" },
    { connection: "shop", what: "table", table: "orders" },
    { connection: "shop", what: "stats", table: "orders" },
    { connection: "shop", what: "quality", table: "orders" },
  ],
  [T.DbProject]: [{ what: "map" }, { what: "drift" }],
  [T.DbSchematic]: [{ task: "orders of a customer" }],
  [T.DbQuery]: [
    {
      connection: "shop",
      sql: "SELECT status, count(*) AS n FROM orders GROUP BY 1",
    },
  ],
  [T.DbWrite]: [
    {
      connection: "shop",
      statements: [{ sql: "UPDATE orders SET status = 'paid' WHERE id = 2" }],
    },
  ],
  [T.ProjectInspect]: [
    { what: "routes" },
    { what: "feature", name: "orders" },
    { what: "environment" },
  ],
  [T.ApiInspect]: [{ what: "overview" }, { what: "compare" }],
  [T.ApiRequest]: [{ url: "http://localhost:3999/orders/1" }],
  [T.GitInspect]: [
    { what: "changes" },
    { what: "trace", path: MONEY, symbol: "round" },
  ],
  [T.TestInspect]: [
    { what: "runs" },
    { what: "error", text: "Error: x\n    at round (src/util/money.ts:2:3)" },
  ],
  [T.FileInspect]: [
    { what: "structure", path: "README.md" },
    { what: "large" },
  ],
  [T.SystemInspect]: [{ what: "memory" }, { what: "ports", ports: [59999] }],
  [T.DataInspect]: [{}, { source: "data/visits.csv" }],
  [T.DataQuery]: [
    {
      sql: "SELECT channel, sum(visits) AS n FROM v GROUP BY 1",
      sources: { v: "data/visits.csv" },
    },
  ],
  [T.DataAnalyze]: [{ source: "data/visits.csv", operation: "summary" }],
  [T.DataChart]: [
    {
      type: "bar",
      source: "data/visits.csv",
      x: "channel",
      y: ["visits"],
      aggregate: "sum",
    },
  ],
  [T.DataTable]: [{ source: "data/visits.csv" }],
  [T.DataReport]: [
    { question: "How many?", findings: ["Some"], datasets: ["visits"] },
  ],
  [T.DataExport]: [{ source: "data/visits.csv", path: "out/visits.json" }],
  [T.FindTests]: [{ files: [SERVICE] }],
  [T.RunTests]: [{ files: ["test/orders.service.spec.ts"] }],
  [T.RunChecks]: [{ kind: "typecheck" }],
  [T.GetProjectMemory]: [{}],
  [T.UpdateProjectMemory]: [
    { section: "conventions", text: "Money is rounded to cents." },
  ],
  [T.SaveTaskState]: [{ findings: ["round is in money.ts"] }],
  [T.GetTaskState]: [{}],
  [T.UpdatePlan]: [
    {
      objective: "Fix totals",
      steps: [{ text: "Read money.ts", status: "in_progress" }],
    },
  ],
  [T.AskUser]: [
    { questions: [{ question: "Which one?", options: ["a", "b"] }] },
  ],
  [T.RunReadScript]: [
    { code: "return (await tools.files('src/**/*.ts')).length;" },
  ],
  [T.FindCapabilities]: [{ query: "find a free port" }, {}],
  [T.DraftCapability]: [
    {
      kind: "skill",
      name: "round-money",
      files: [
        {
          path: "SKILL.md",
          content:
            "---\nname: round-money\ndescription: How money is rounded here\nversion: 1.0.0\n---\nUse round().\n",
        },
      ],
    },
  ],
  [T.ChangeCapability]: [
    { action: "install", kind: "skill", name: "round-money" },
  ],
  [T.RunWorkflow]: [{ name: "look" }],
  [T.GitStatus]: [{}],
  [T.GitBranches]: [{}],
  [T.GitLog]: [{}, { path: MONEY }],
  [T.GitShow]: [{}, { rev: "HEAD~1" }],
  [T.GitDiff]: [{}, { from: "HEAD~1", to: "HEAD" }],
  [T.GitChangedFiles]: [{}],
  [T.GitFileHistory]: [{ path: MONEY }],
  [T.GitBlame]: [{ path: MONEY, start_line: 1, end_line: 2 }],
  [T.GitSearchCommits]: [{ query: "shop" }],
  [T.RunTerminalCommand]: [{ command: "echo hello" }],
  [T.CreateRuleBlock]: [{ name: "Money", rule: "Round to cents." }],
  [T.RequestRule]: [{ name: "Style" }],
  [T.ReadSkill]: [{ skillName: "release" }],
  [T.ViewRepoMap]: [{}],
  [T.ViewSubdirectory]: [{ directory_path: "src" }],
  [T.GrepSearch]: [{ query: "round\\(" }],
} as any;
