/**
 * What the tools say about a real project (this one), against the same worked out another way: the
 * TypeScript compiler for imports and symbols, Git itself for the history, plain loops for data. It
 * is the measure for every change that makes them faster: precision and recall may not go down.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.CONTINUE_GLOBAL_DIR = require("node:fs").mkdtempSync(
    require("node:path").join(
      require("node:os").tmpdir(),
      "continue-truth-home-",
    ),
  );
});

import type { Tool, ToolExtras } from "../..";
import { runCall } from "../approval/boundary";
import { BuiltInToolNames as T } from "../builtIn";
import {
  getProjectIndex,
  type ProjectIndex,
} from "../projectIndex/projectIndex";
import { allTools, worldIde } from "./world";

const CORE = path.resolve(__dirname, "../..");
const ide = worldIde(CORE);
let tools: Tool[] = [];
let n = 0;
async function ask(name: T, args: object, on = ide): Promise<string> {
  const tool = tools.find((t) => t.function.name === name)!;
  const id = `truth-${++n}`;
  const r: any = await runCall(
    tool,
    {
      id,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
    {
      ide: on,
      tool,
      toolCallId: id,
      config: {
        tools,
        rules: [],
        selectedModelByRole: { chat: { contextLength: 65536 } },
      },
    } as unknown as ToolExtras,
    { auto: true } as any,
  );
  if (r.errorMessage) throw new Error(`${name}: ${r.errorMessage}`);
  return r.contextItems.map((i: any) => i.content).join("\n");
}
/** The same files on every run. */
const some = <X>(list: X[], count: number): X[] =>
  list
    .filter((_, i) => i % Math.max(1, Math.floor(list.length / count)) === 0)
    .slice(0, count);

let index: ProjectIndex;
const source = new Map<string, ts.SourceFile>();
beforeAll(async () => {
  tools = await allTools(ide);
  index = await getProjectIndex(ide);
  for (const f of index.sourceFiles)
    if (/\.tsx?$/.test(f))
      source.set(
        f,
        ts.createSourceFile(
          f,
          fs.readFileSync(path.join(CORE, f), "utf8"),
          ts.ScriptTarget.Latest,
          true,
        ),
      );
}, 120_000);

describe("imports, against the compiler", () => {
  it("finds the edges that there are, and none that there are not", () => {
    const options: ts.CompilerOptions = {
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowJs: true,
      resolveJsonModule: true,
    };
    const cache = ts.createModuleResolutionCache(CORE, (x) => x, options);
    const truth = new Set<string>();
    for (const [f, sf] of source) {
      const add = (spec: ts.Node | undefined) => {
        if (!spec || !ts.isStringLiteralLike(spec)) return;
        const to = ts.resolveModuleName(
          spec.text,
          path.join(CORE, f),
          options,
          ts.sys,
          cache,
        ).resolvedModule?.resolvedFileName;
        const rel = to && path.relative(CORE, to);
        if (
          rel &&
          !rel.startsWith("..") &&
          !rel.includes("node_modules") &&
          source.has(rel) &&
          rel !== f
        )
          truth.add(`${f} → ${rel}`);
      };
      const walk = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
          add(node.moduleSpecifier);
        else if (
          ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            node.expression.getText() === "require")
        )
          add(node.arguments[0]);
        ts.forEachChild(node, walk);
      };
      walk(sf);
    }
    const said = new Set<string>();
    for (const [f, edges] of index.importsOf)
      if (source.has(f))
        for (const e of edges) if (source.has(e.to)) said.add(`${f} → ${e.to}`);
    const missed = [...truth].filter((e) => !said.has(e));
    const made = [...said].filter((e) => !truth.has(e));
    const recall = 1 - missed.length / truth.size;
    const precision = 1 - made.length / said.size;
    if (process.env.TRUTH)
      console.log({
        truth: truth.size,
        recall,
        precision,
        missed: missed.slice(0, 20),
        made: made.slice(0, 20),
      });
    expect(truth.size).toBeGreaterThan(1000);
    expect(recall).toBeGreaterThan(0.99);
    expect(precision).toBeGreaterThan(0.99);
  }, 120_000);
});

describe("symbols, against the compiler", () => {
  it("read_symbol gives the whole of a declaration, and of the right one", async () => {
    const all: [string, string, string][] = [];
    for (const [f, sf] of source) {
      if (/\.d\.ts$|vitest|\.test\./.test(f)) continue;
      const names = sf.statements.filter(
        (s): s is ts.FunctionDeclaration | ts.ClassDeclaration =>
          (ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) && !!s.name,
      );
      const count = new Map<string, number>();
      for (const s of names)
        count.set(s.name!.text, (count.get(s.name!.text) ?? 0) + 1);
      for (const s of names)
        if (count.get(s.name!.text) === 1 && s.getText().length < 6000)
          all.push([f, s.name!.text, s.getText()]);
    }
    const wrong: string[] = [];
    let asks = 0;
    const asked = some(all, 60);
    for (const [filepath, symbol, text] of asked) {
      const r = await ask(T.ReadSymbol, { filepath, symbol }).catch((e) =>
        String(e),
      );
      // the numbers of the lines stand before them
      const got = r.replace(/^\s*\d+\|\s?/gm, "").replace(/\s+/g, "");
      // a member of the same name is in the file too: it says so and gives none, which is no mistake
      if (/none was chosen/.test(r)) asks++;
      else if (!got.includes(text.replace(/\s+/g, "")))
        wrong.push(`${filepath} ${symbol}: ${r.slice(0, 160)}`);
    }
    if (process.env.TRUTH) console.log({ asked: asked.length, asks, wrong });
    expect(wrong).toEqual([]);
    expect(asks / asked.length).toBeLessThan(0.05);
  }, 120_000);

  it("file_outline names every function and class on the top level", async () => {
    const wrong: string[] = [];
    const files = some(
      [...source.keys()].filter(
        (f) =>
          !/\.d\.ts$|vitest|\.test\./.test(f) &&
          source.get(f)!.statements.length < 60,
      ),
      60,
    );
    for (const f of files) {
      const names = source
        .get(f)!
        .statements.flatMap((s) =>
          (ts.isFunctionDeclaration(s) ||
            ts.isClassDeclaration(s) ||
            ts.isInterfaceDeclaration(s)) &&
          s.name
            ? [s.name.text]
            : [],
        );
      if (!names.length) continue;
      const r = await ask(T.FileOutline, { filepath: f });
      for (const x of names)
        if (!new RegExp(`\\b${x}\\b`).test(r)) wrong.push(`${f} ${x}`);
    }
    if (process.env.TRUTH) console.log({ wrong });
    expect(wrong).toEqual([]);
  }, 120_000);
});

describe("tests of a file, against names and imports", () => {
  it("what tests a file by its name or imports it comes first", async () => {
    const byImport = (f: string) =>
      (index.importedBy.get(f) ?? [])
        .map((e) => e.from)
        .filter((t) => /\.(vitest|test)\.ts$/.test(t));
    const tested = [...source.keys()].filter(
      (f) => !/\.(vitest|test)\.|\.d\.ts/.test(f) && byImport(f).length > 0,
    );
    let found = 0;
    let first = 0;
    let total = 0;
    const missed: string[] = [];
    for (const f of some(tested, 80)) {
      const same = f.replace(/\.tsx?$/, "");
      const own = byImport(f).find((t) => t.startsWith(`${same}.`));
      const r = await ask(T.FindTests, { files: [f] });
      total++;
      if (byImport(f).some((t) => r.includes(t))) found++;
      else missed.push(f);
      if (own ? r.startsWith(own) : true) first++;
      else missed.push(`${own} not first`);
    }
    if (process.env.TRUTH) console.log({ total, found, first, missed });
    expect(found).toBe(total);
    expect(first / total).toBeGreaterThan(0.95);
  }, 120_000);
});

describe("text search, against reading every file", () => {
  it.each(["resolveEditPath", "throw new ContinueError", "AsyncLocalStorage"])(
    "%s",
    async (query) => {
      const truth = [...source.keys()].filter((f) =>
        fs
          .readFileSync(path.join(CORE, f), "utf8")
          .toLowerCase()
          .includes(query.toLowerCase()),
      );
      const r = await ask(T.GrepSearch, { query });
      const said = [...source.keys()].filter((f) =>
        new RegExp(
          `(?:^|[\\s/])${f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`,
          "m",
        ).test(r),
      );
      expect(said.filter((f) => !truth.includes(f))).toEqual([]);
      // all of them, or it says that there are more
      if (said.length < truth.length)
        expect(r).toMatch(/more|not shown|first \d+/i);
      expect(said.length).toBeGreaterThan(0);
    },
  );
});

describe("history and data", () => {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "continue-truth-")),
  );
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...a: string[]) =>
    execFileSync("git", ["-c", "user.name=Ann", "-c", "user.email=a@x", ...a], {
      cwd: dir,
    }).toString();

  it("commits, files and lines are those of Git", async () => {
    git("init", "-q", "-b", "main");
    for (let i = 0; i < 12; i++) {
      fs.writeFileSync(path.join(dir, `f${i % 3}.txt`), `line ${i}\nsame\n`);
      git("add", "-A");
      git("commit", "-q", "-m", `change ${i}`);
    }
    const on = worldIde(dir);
    const log = await ask(T.GitLog, {}, on);
    for (const h of git("log", "--format=%h").trim().split("\n"))
      expect(log).toContain(h.slice(0, 7));
    const history = await ask(T.GitFileHistory, { path: "f1.txt" }, on);
    for (let i = 0; i < 12; i++)
      expect(
        history.includes(`change ${i}\n`) ||
          new RegExp(`change ${i}\\b`).test(history),
        `change ${i}`,
      ).toBe(i % 3 === 1);
    const blame = await ask(
      T.GitBlame,
      { path: "f1.txt", start_line: 1, end_line: 2 },
      on,
    );
    const [a, b] = git("blame", "-s", "f1.txt")
      .trim()
      .split("\n")
      .map((l) => l.slice(0, 7).replace("^", ""));
    expect(blame).toContain(a);
    expect(blame).toContain(b);
  });

  it("sums, medians, deviations and correlations are right, also with gaps", async () => {
    let seed = 11;
    const next = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const rows = Array.from({ length: 5000 }, (_, i) => {
      const x = Math.round(next() * 10_000) / 100;
      return {
        g: "abcd"[i % 4],
        x: i % 50 === 0 ? null : x,
        y: Math.round((3 * x + next() * 40) * 100) / 100,
      };
    });
    fs.writeFileSync(
      path.join(dir, "d.csv"),
      `g,x,y\n${rows.map((r) => `${r.g},${r.x ?? ""},${r.y}`).join("\n")}\n`,
    );
    const on = worldIde(dir);
    const xs = rows
      .flatMap((r) => (r.x === null ? [] : [r.x]))
      .sort((a, b) => a - b);
    const mean = (v: number[]) => v.reduce((p, c) => p + c, 0) / v.length;
    const numbers = (t: string) =>
      (t.replace(/(?<=\d),(?=\d{3})/g, "").match(/-?\d+(?:\.\d+)?/g) ?? []).map(
        Number,
      );
    const near = (t: string, v: number, eps = 0.006) =>
      expect(
        numbers(t).some(
          (z) => Math.abs(z - v) <= eps * Math.max(1, Math.abs(v) / 100),
        ),
        `${v} in ${t.slice(0, 700)}`,
      ).toBe(true);

    const summary = await ask(
      T.DataAnalyze,
      { source: "d.csv", operation: "summary", columns: ["x"] },
      on,
    );
    const m = mean(xs);
    near(summary, m);
    near(
      summary,
      (xs[Math.floor((xs.length - 1) / 2)] +
        xs[Math.ceil((xs.length - 1) / 2)]) /
        2,
    );
    near(
      summary,
      Math.sqrt(xs.reduce((p, c) => p + (c - m) ** 2, 0) / (xs.length - 1)),
    );
    near(summary, 100); // that are missing

    const both = rows.filter((r) => r.x !== null) as { x: number; y: number }[];
    const mx = mean(both.map((r) => r.x));
    const my = mean(both.map((r) => r.y));
    const r =
      both.reduce((p, c) => p + (c.x - mx) * (c.y - my), 0) /
      Math.sqrt(
        both.reduce((p, c) => p + (c.x - mx) ** 2, 0) *
          both.reduce((p, c) => p + (c.y - my) ** 2, 0),
      );
    near(
      await ask(
        T.DataAnalyze,
        { source: "d.csv", operation: "correlation", columns: ["x", "y"] },
        on,
      ),
      Math.round(r * 100) / 100,
      0.011,
    );

    const sums = await ask(
      T.DataQuery,
      {
        sql: "SELECT g, round(sum(y),2) AS s, count(x) AS n FROM d GROUP BY g ORDER BY g",
        sources: { d: "d.csv" },
      },
      on,
    );
    for (const g of "abcd") {
      near(
        sums,
        rows.filter((z) => z.g === g).reduce((p, c) => p + c.y, 0),
        0.0001,
      );
      near(sums, rows.filter((z) => z.g === g && z.x !== null).length, 0);
    }
  }, 60_000);
});
