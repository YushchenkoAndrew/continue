import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "graph-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = `${dir}/home`;
  nodeFs.mkdirSync(`${dir}/home`);
  return dir as string;
});
vi.mock("../../context/retrieval/retrieval", () => ({
  retrieveContextItemsFromEmbeddings: async () => [],
}));

import { walkDirCache } from "../../indexing/walkDir";
import { parsePreparedContext } from "../../util/contextMap";
import { dependencyGraphImpl } from "../implementations/dependencyGraph";
import { codebaseToolImpl } from "../implementations/codebaseTool";
import { prepareContextImpl } from "../implementations/prepareContext";
import { projectMapImpl } from "../implementations/projectMap";
import { findTestsImpl } from "../implementations/verification";
import { ideFor } from "./bench/corpora";
import { writeMonorepo } from "./bench/monorepo";
import { countOf, embeddedText, factsFrom, hashWord, wordsIn } from "./facts";
import { fuseHits } from "./fuse";
import { flush, readGraph } from "./graphStore";
import {
  forgetIndexes,
  getProjectIndex,
  getProjectIndexes,
  indexOf,
} from "./projectIndex";
import { rankFiles } from "./rank";
import { taskMap } from "./taskMap";

const ROOT = path.join(tmp, "work");
const put = (file: string, text: string, root = ROOT) => {
  const at = path.join(root, file);
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.writeFileSync(at, text);
};
const extras = (ide: any, contextLength = 32768): any => ({
  ide,
  config: { selectedModelByRole: { chat: { contextLength } } },
});
const force = (ide: any) => {
  walkDirCache.invalidate(); // as the editor does when files come and go
  return getProjectIndex(ide, { force: true });
};

beforeEach(() => {
  walkDirCache.invalidate();
  forgetIndexes();
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.rmSync(path.join(tmp, "home/index"), { recursive: true, force: true });
  fs.mkdirSync(ROOT);
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("what is remembered of a file", () => {
  it("one form for the words of names and sentences", () => {
    expect(wordsIn("getOrderDetails approvals approved approving")).toEqual([
      "order",
      "detail",
      "approv",
      "approv",
      "approv",
    ]);
    expect(wordsIn("HTTPServer stopped running")).toEqual(
      expect.arrayContaining(["http", "serv", "stop"]),
    );
  });

  it("declarations with their lines, and what the file says about itself", () => {
    const f = factsFrom(
      "// generated, do not edit\nexport class A {}\nconst hidden = 1;\nexport const b = 2;\nasync function c() {}\n",
      "x.ts",
    );
    expect(f.declared).toEqual([
      { name: "A", line: 2, exported: true },
      { name: "b", line: 4, exported: true },
      { name: "c", line: 5, exported: false },
    ]);
    expect(f.mark).toBe("generated");
    expect(
      factsFrom("def run(x):\n  pass\n\nclass Job:\n", "a.py").declared,
    ).toMatchObject([
      { name: "run", line: 1 },
      { name: "Job", line: 4 },
    ]);
    expect(countOf(f.words, hashWord("hidden"))).toBe(1);
    expect(countOf(f.words, hashWord("nowhere"))).toBe(0);
  });

  it("a chunk is embedded with its place and names, not with the folders of this machine", () => {
    const t = embeddedText(
      "file:///home/someone/a/b/c/d/src/orders/ordersService.ts",
      "class OrdersService {}",
    );
    expect(t.split("\n")[0]).toBe(
      "b c d src orders orders service ts orders service",
    );
    expect(t).not.toContain("someone");
  });
});

describe("the graph of a workspace", () => {
  const files = () => {
    put(
      "tsconfig.json",
      '{ "compilerOptions": { "baseUrl": ".", "paths": { "@data": ["data/index.ts"] } } }',
    );
    put("data/a.entity.ts", "export class AEntity {}\n");
    put("data/b.entity.ts", "export class BEntity {}\n");
    put("data/deep/index.ts", 'export * from "../b.entity";\n');
    put(
      "data/index.ts",
      'export * from "./a.entity";\nexport { BEntity as Bee } from "./deep";\nexport * from "./deep";\n',
    );
    put(
      "app/use.ts",
      'import { AEntity } from "@data";\nimport { x } from "./gone";\nexport const u = AEntity;\n',
    );
    put(
      "app/both.ts",
      'import {\n  AEntity,\n  type BEntity,\n} from "@data";\n',
    );
  };

  it("follows aliases and index files to the file that declares the name", async () => {
    files();
    const i = await force(ideFor(ROOT));
    expect(i.importsOf.get("app/use.ts")).toMatchObject([
      { to: "data/index.ts", line: 1 },
    ]);
    expect(i.behind.get("app/use.ts")).toEqual([
      { from: "app/use.ts", to: "data/a.entity.ts", line: 1 },
    ]);
    expect(i.behind.get("app/both.ts")!.map((e) => e.to)).toEqual([
      "data/a.entity.ts",
      "data/b.entity.ts",
    ]);
    expect(i.behindBy.get("data/b.entity.ts")!.map((e) => e.from)).toEqual([
      "app/both.ts",
    ]);
    expect(i.unresolved).toEqual([
      { from: "app/use.ts", spec: "./gone", line: 2 },
    ]);
    const [item] = await dependencyGraphImpl(
      { target: "app/use.ts" },
      extras(ideFor(ROOT)),
    );
    expect(item.content).toContain("data/a.entity.ts [1]");
    expect(item.content).toContain('Not found: "./gone" (line 2)');
  });

  it("index files that pass on each other come to an end", async () => {
    put("a/index.ts", 'export * from "../b";\nexport * from "./x";\n');
    put("b/index.ts", 'export * from "../a";\n');
    put("a/x.ts", "export const x = 1;\n");
    put("main.ts", 'import { x } from "./b";\n');
    const i = await force(ideFor(ROOT));
    expect(i.importsOf.get("main.ts")).toHaveLength(1);
  });

  it("reads only what changed, and forgets what is gone", async () => {
    files();
    const ide = ideFor(ROOT);
    const read = vi.spyOn(ide, "readFile");
    expect((await force(ide)).stats.updated).toBe(6);
    read.mockClear();
    put("app/use.ts", 'import { BEntity } from "@data";\n');
    fs.utimesSync(
      path.join(ROOT, "app/use.ts"),
      new Date(),
      new Date(Date.now() + 5000),
    );
    fs.rmSync(path.join(ROOT, "app/both.ts"));
    const i = await force(ide);
    expect(i.stats.updated).toBe(1);
    expect(read.mock.calls.filter(([u]: any) => /\.ts$/.test(u))).toHaveLength(
      1,
    );
    expect(i.behind.get("app/use.ts")!.map((e) => e.to)).toEqual([
      "data/b.entity.ts",
    ]);
    expect(i.behindBy.get("data/a.entity.ts")).toBeUndefined();
    expect(i.facts.has("app/both.ts")).toBe(false);
  });

  it("knows after a restart what it knew, checks it, and holds no source text", async () => {
    files();
    put("app/secret.ts", 'export const hidden = "correct horse battery";\n');
    const ide = ideFor(ROOT);
    const uri = pathToFileURL(ROOT).toString();
    const first = await force(ide);
    const entries = new Map(
      [...first.facts].map(([f, facts]) => [
        f,
        {
          mtime: fs.statSync(path.join(ROOT, f)).mtimeMs,
          imports: [],
          facts,
        },
      ]),
    );
    flush(uri, entries as any);
    const [file] = fs.readdirSync(path.join(tmp, "home/index/graph"));
    const at = path.join(tmp, "home/index/graph", file);
    expect(fs.readFileSync(at, "utf8")).not.toMatch(/horse|battery/);
    expect(fs.statSync(at).mode & 0o077).toBe(0);
    expect(readGraph(uri)!.get("data/a.entity.ts")!.facts).toEqual(
      first.facts.get("data/a.entity.ts"),
    );

    forgetIndexes();
    fs.utimesSync(
      path.join(ROOT, "app/use.ts"),
      new Date(),
      new Date(Date.now() + 9000),
    );
    const again = await getProjectIndex(ide);
    expect(again.stats).toMatchObject({ restored: 6, updated: 1 });

    fs.writeFileSync(at, "{ damaged");
    forgetIndexes();
    expect((await getProjectIndex(ide)).stats).toMatchObject({
      restored: 0,
      updated: 7,
    });
  });

  it("two folders stay two: the same path in both is not mixed up", async () => {
    const other = path.join(tmp, "other");
    fs.rmSync(other, { recursive: true, force: true });
    for (const [root, x] of [
      [ROOT, "One"],
      [other, "Two"],
    ]) {
      put(
        "src/orders.service.ts",
        `import { Order${x} } from "./order";\nexport class Orders${x}Service {}\n`,
        root,
      );
      put("src/order.ts", `export class Order${x} {}\n`, root);
    }
    const ide = {
      ...ideFor(ROOT),
      getWorkspaceDirs: async () =>
        [ROOT, other].map((d) => pathToFileURL(d).toString()),
    };
    const all = await getProjectIndexes(ide);
    expect(all).toHaveLength(2);
    const r = rankFiles(all, "OrdersTwoService has to check the order");
    expect(r.files[0].index).toBe(all[1]);
    expect(r.files[0].path).toBe("src/orders.service.ts");
    const [map] = await prepareContextImpl(
      { task: "Fix OrdersTwoService" },
      extras(ide),
    );
    expect(map.content).toContain(`${other}/src/orders.service.ts`);
    const found = await indexOf(ide, "src/order.ts");
    expect(found.others).toHaveLength(1);
    const [graph] = await dependencyGraphImpl(
      { target: `${other}/src/order.ts` },
      extras(ide),
    ).catch((e) => [{ content: String(e) }]);
    expect(graph.content).toContain("src/orders.service.ts");
    const [overview] = await projectMapImpl({ path: "other" }, extras(ide));
    expect(overview.content).toContain("other (2), this one");
  });
});

describe("what a request is about", () => {
  it("the chain from the route to the row, with its tests, and not the old copy", async () => {
    const labels = writeMonorepo(ROOT, 900);
    const ide = ideFor(ROOT);
    const index = await force(ide);
    const q = labels.find((l) => l.query.startsWith("Return the owner"))!;
    const r = rankFiles([index], q.query);
    const first = r.files.slice(0, 10).map((f) => f.path);
    expect(
      q.files.filter((f) => first.includes(f)).length,
    ).toBeGreaterThanOrEqual(4);
    expect(r.tests.slice(0, 3).map((t) => t.path)).toContain(q.tests[0]);
    const at = (part: RegExp) => r.files.findIndex((f) => part.test(f.path));
    expect(at(/apps\/api\/.*controller/)).toBeLessThan(at(/legacy|generated/));

    const map = await taskMap(ide, r, q.query, { tokens: 300 });
    expect(map.tokens).toBeLessThanOrEqual(330);
    expect(map.text).toContain("Tests, fixtures and factories (not run):");
    const [item] = await prepareContextImpl({ task: q.query }, extras(ide));
    expect(parsePreparedContext(item.content).map((f) => f.path)).toEqual(
      expect.arrayContaining(q.files.slice(0, 3)),
    );
    // what is a guess says so
    expect(item.content).toMatch(/~named after/);
    expect(item.content).toMatch(/— (?:~[^;]+; )?imported by \S+|— imports/);
  });

  it("a name that is declared wins over files that only have the words", async () => {
    put(
      "src/a.ts",
      "// order totals order totals order totals\nexport const x = 1;\n",
    );
    put("src/calc.ts", "export function computeOrderTotals() {}\n");
    const r = rankFiles(
      [await force(ideFor(ROOT))],
      "computeOrderTotals is wrong for refunds",
    );
    expect(r.files[0].path).toBe("src/calc.ts");
    expect(r.files[0].reasons[0]).toEqual({
      text: "declares computeOrderTotals",
      trust: "verified",
    });
    expect(r.confidence).toBe(1);
  });

  it("a request that names nothing of the project is not answered with confidence", async () => {
    writeMonorepo(ROOT, 700);
    const r = rankFiles(
      [await force(ideFor(ROOT))],
      "Thanks, looks good to me",
    );
    expect(r.confidence).toBeLessThan(0.3);
  });

  it("tests over one step, said as what it is", async () => {
    put("src/s.service.ts", "export class S {}\n");
    put(
      "src/s.module.ts",
      'import { S } from "./s.service";\nexport class M {}\n',
    );
    put(
      "test/app.e2e-spec.ts",
      'import { M } from "../src/s.module";\nit("x", () => {});\n',
    );
    const [item] = await findTestsImpl(
      { files: ["src/s.service.ts"] },
      extras(ideFor(ROOT)),
    );
    expect(item.content).toContain("test/app.e2e-spec.ts");
    expect(item.content).toContain("whether it runs this code is not known");
  });

  it("without an index of meanings the search still names files", async () => {
    put("src/invoice.service.ts", "export class InvoiceService {}\n");
    const [item] = await codebaseToolImpl(
      { query: "where are invoices handled" },
      extras(ideFor(ROOT)),
    );
    expect(item.content).toContain("src/invoice.service.ts");
    expect(item.content).toContain("The code index has nothing for this");
  });

  it("not all hits from one file", async () => {
    put("src/a.ts", "export const alpha = 1;\n");
    put("src/b.ts", "export const beta = 1;\n");
    const ranking = rankFiles([await force(ideFor(ROOT))], "beta");
    const hits = ["a", "a", "a", "a", "a", "b"].map((f, i) => ({
      f: `src/${f}.ts`,
      i,
    }));
    const out = fuseHits(hits, (h) => h.f, ranking);
    expect(out.hits[0].f).toBe("src/b.ts");
    expect(out.dropped).toBe(2);
  });
});
