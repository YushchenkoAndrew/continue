import { beforeEach, describe, expect, it, vi } from "vitest";

import type { LanguageQueryDocumentSymbol } from "../..";
import * as readFile from "../implementations/readFile";
import { callTool } from "../callTool";
import { getBaseToolDefinitions } from "..";
import { reconcile } from "./reconcile";
import { blockAt, searchSource } from "./recover";
import { statusOfMissing } from "./report";
import { resolveSymbol } from "./resolve";
import { symbolIndex } from "./SymbolIndexService";
import { symbolAnswer, tsDocumentSymbols } from "./testing/tsServer";
import { extractWithTreeSitter } from "./treeSitterProvider";
import { emptyIndex, finalizeTree, SymbolIndex, SymbolNode } from "./types";

const ROOT = "file:///w";
const SPEC = "src/v1/requests/__tests__/requests.e2e-spec.ts";

/** The shape of the reported file: 8 constants and one suite whose title holds the rest. */
const SPEC_TEXT = `import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';

const BASE = '/v1/requests';
const DETAILS = \`\${BASE}/details\`;
const TOKEN = 'token';
const SUPPLIER_ID = 1;
const REQUEST_ID = 2;
const STATUS = { open: 'open' };
const LIMIT = 10;
const HEADERS = { authorization: TOKEN };

describe('Requests module E2E tests', () => {
  let app: INestApplication;
  const createRequest = () => ({ id: REQUEST_ID });

  beforeAll(async () => {
    app = await bootstrap();
  });

  describe('GET /details', () => {
    it('returns the output format', async () => {
      const res = await request(app.getHttpServer()).get(DETAILS);
      [res].forEach((r) => {
        expect(r.status).toBe(200);
      });
    });

    it("supports 'raw' output", async () => {});
  });
});
`;

function fakeIde(
  files: Record<string, string>,
  symbols?: (
    text: string,
    uri: string,
  ) => LanguageQueryDocumentSymbol[] | "error",
): any {
  const get = (uri: string) => files[uri.replace(`${ROOT}/`, "")];
  return {
    getWorkspaceDirs: async () => [ROOT],
    fileExists: async (uri: string) => get(uri) !== undefined,
    readFile: vi.fn(async (uri: string) => get(uri)),
    languageQuery: async ({ filepath }: { filepath: string }) => {
      if (!symbols) return { supported: false, message: "none installed" };
      const text = get(filepath);
      const answer = symbols(text, filepath);
      if (answer === "error") throw new Error("server crashed");
      return symbolAnswer(text, answer);
    },
  };
}

const TOOLS = getBaseToolDefinitions();

async function readSymbol(
  ide: any,
  args: { filepath?: string; symbol: string; index?: number },
  tools: any = TOOLS,
) {
  const tool = TOOLS.find((t) => t.function.name === "read_symbol")!;
  return callTool(
    tool,
    {
      id: "c1",
      type: "function",
      function: {
        name: "read_symbol",
        arguments: JSON.stringify({ filepath: SPEC, ...args }),
      },
    },
    {
      ide,
      tool,
      config: {
        tools,
        selectedModelByRole: { chat: { contextLength: 32768 } },
      },
    } as any,
  );
}

const index = async (ide: any, file: string) =>
  (await symbolIndex.load(ide, `${ROOT}/${file}`)).index;
const names = (idx: SymbolIndex) => idx.all.map((n) => n.name);

beforeEach(() => {
  symbolIndex.clear();
  vi.restoreAllMocks();
});

describe("the reported file", () => {
  const SUITE = "describe('Requests module E2E tests') callback";

  it("both extractors now report the suite, so extraction is complete", async () => {
    const idx = await index(
      fakeIde({ [SPEC]: SPEC_TEXT }, (t) => tsDocumentSymbols(t)),
      SPEC,
    );
    expect(idx.status).toBe("complete");
    expect(idx.diagnostics).toEqual([]);
    const suite = idx.roots.filter((n) => n.callback);
    expect(suite.map((n) => [n.name, n.source])).toEqual([[SUITE, "both"]]);
    expect(suite[0].range).toMatchObject({ startLine: 12, endLine: 30 });
  });

  it("`describe` is answered with the suite and its source", async () => {
    const ide = fakeIde({ [SPEC]: SPEC_TEXT }, (t) => tsDocumentSymbols(t));
    for (const symbol of [
      "describe",
      "Requests module E2E tests",
      SUITE,
      `describe("Requests module E2E tests")`,
    ]) {
      const r = await readSymbol(ide, { symbol });
      expect(r.errorMessage, symbol).toBeUndefined();
      expect(r.contextItems[0].description, symbol).toContain("(lines 13-31)");
      expect(r.contextItems[0].content).toContain("createRequest");
      expect(r.contextItems[0].content).not.toContain("INCONCLUSIVE");
    }
  });

  it("the same without a language server", async () => {
    const r = await readSymbol(fakeIde({ [SPEC]: SPEC_TEXT }), {
      symbol: "describe",
    });
    expect(r.contextItems[0].description).toContain("(lines 13-31)");
  });
});

describe("reconciliation", () => {
  const node = (
    name: string,
    source: "lsp" | "ast",
    line: number,
    more: Partial<SymbolNode> = {},
  ): SymbolNode => ({
    name,
    qualifiedName: name,
    kind: "function",
    range: { startLine: line, startColumn: 0, endLine: line + 2, endColumn: 1 },
    children: [],
    source,
    ...more,
  });
  const side = (source: "lsp" | "ast", roots: SymbolNode[]): SymbolIndex => {
    const idx = emptyIndex("file:///a.ts", "typescript", 40, "complete", []);
    idx.source = source;
    idx.modelled = source === "ast";
    idx.roots = roots;
    idx.all = finalizeTree(roots);
    return idx;
  };
  const merge = (lsp: SymbolNode[], ast: SymbolNode[]) =>
    reconcile(
      "file:///a.ts",
      "typescript",
      40,
      side("lsp", lsp),
      side("ast", ast),
      { lsp: { state: "used" }, ast: { state: "used" } },
    );
  const cb = (callee: string, label: string) => ({ callee, label });

  it("keeps a callback only the language server found, finds it, and reports the gap", () => {
    const idx = merge(
      [node("suite('x') callback", "lsp", 5, { callback: cb("suite", "'x'") })],
      [node("other", "ast", 1)],
    );
    expect(names(idx)).toEqual(["other", "suite('x') callback"]);
    expect(idx.status).toBe("partial");
    expect(idx.diagnostics.join()).toContain("suite('x') callback");
    // the declaration one extractor missed is a result, not an inconclusive lookup
    expect(resolveSymbol(idx, "suite")).toMatchObject({
      status: "found",
      match: { node: { source: "lsp" } },
    });
  });

  it("merges one callback written with other quotes, and neighbours with equal text pairwise", () => {
    const idx = merge(
      [
        node("t('a') callback", "lsp", 1, { callback: cb("t", "'a'") }),
        node("t('a') callback", "lsp", 10, { callback: cb("t", "'a'") }),
      ],
      [
        node('t("a") callback', "ast", 1, { callback: cb("t", '"a"') }),
        node('t("a") callback', "ast", 10, { callback: cb("t", '"a"') }),
      ],
    );
    expect(idx.roots.map((n) => [n.range.startLine, n.source])).toEqual([
      [1, "both"],
      [10, "both"],
    ]);
    expect(idx.status).toBe("complete");
    // two blocks with the same text are two blocks, not overloads of one
    expect(resolveSymbol(idx, "t")).toMatchObject({ status: "ambiguous" });
  });

  it("the same function under two names is one declaration, findable by both", () => {
    const idx = merge([node("exports", "lsp", 3)], [node("main", "ast", 3)]);
    expect(idx.roots).toHaveLength(1);
    expect(idx.roots[0]).toMatchObject({ name: "main", aliases: ["exports"] });
    expect(resolveSymbol(idx, "exports").status).toBe("found");
  });

  it("distinct declarations with one name are not merged", () => {
    const idx = merge(
      [node("a", "lsp", 1), node("a", "lsp", 20)],
      [node("a", "ast", 1)],
    );
    expect(idx.roots.map((n) => [n.range.startLine, n.source])).toEqual([
      [1, "both"],
      [20, "lsp"],
    ]);
    expect(idx.status).toBe("partial");
  });
});

describe("callbacks and function values", () => {
  const TEXT = `const app = make();
app.get('/users/:id', async (req, res) => {
  const user = 1;
  [user].forEach((u) => { use(u); });
});
app.listen(3000, function started() {});
handlers.create = function () { return 1; };
suite('outer', () => {
  function helper() {}
  let state = 0;
  suite.only('inner', () => {
    check('works', () => { const local = 1; });
    check('works', () => {});
  });
});
(function () {
  function hidden() {}
})();
export default () => 1;
`;

  it("agrees with the real language server on names, nesting and extents", async () => {
    const idx = await index(
      fakeIde({ "a.ts": TEXT }, (t) => tsDocumentSymbols(t, "a.ts")),
      "a.ts",
    );
    expect(idx.status).toBe("complete");
    const seen = idx.all.map((n) => `${n.source} ${n.qualifiedName}`);
    expect(seen).toEqual([
      "both app",
      "both app.get('/users/:id') callback",
      "both started",
      "both create",
      "both suite('outer') callback",
      "both suite('outer') callback.helper",
      "both suite('outer') callback.state",
      "both suite('outer') callback.suite.only('inner') callback",
      "both suite('outer') callback.suite.only('inner') callback.check('works') callback",
      "both suite('outer') callback.suite.only('inner') callback.check('works') callback",
      "ast hidden",
      "both default",
    ]);
  });

  it("nested, anonymous and named functions are found by the names readers use", async () => {
    const ide = fakeIde({ "a.ts": TEXT });
    const at = async (symbol: string) =>
      (await readSymbol(ide, { filepath: "a.ts", symbol })).contextItems[0]
        .description;
    expect(await at("/users/:id")).toContain("(lines 2-5)");
    expect(await at("inner")).toContain("(lines 11-14)");
    expect(await at("started")).toContain("(lines 6-6)");
    expect(await at("handlers.create")).toContain("(lines 7-7)");
    expect(await at("helper")).toContain("(lines 9-9)");
    expect(await at("hidden")).toContain("(lines 17-17)");
    expect(await at("works")).toContain("2 declarations");
  });

  it("works for other languages' blocks", async () => {
    const cases: [string, string, string[]][] = [
      [
        "a_test.go",
        'package p\n\nvar _ = Describe("Cart", func() {\n\tIt("adds", func() {})\n})\n',
        ['Describe("Cart") callback', 'It("adds") callback'],
      ],
      [
        "a.php",
        "<?php\nRoute::get('/a', function () {\n});\nit('adds', fn() => 1);\n",
        ["Route::get('/a') callback", "it('adds') callback"],
      ],
      [
        "a_spec.rb",
        'RSpec.describe Cart do\n  it "adds" do\n    1\n  end\nend\n',
        ["RSpec.describe() callback", 'it("adds") callback'],
      ],
      ["a.cs", 'app.MapGet("/a", () => 1);\n', ['app.MapGet("/a") callback']],
      ["a.py", 'bus.on("paid", lambda e: e.id)\n', ['bus.on("paid") callback']],
    ];
    for (const [file, text, expected] of cases) {
      const r = await extractWithTreeSitter(`${ROOT}/${file}`, text);
      expect(r.ok, file).toBe(true);
      if (r.ok)
        expect(
          names(r.index).filter((n) => n !== "_"),
          file,
        ).toEqual(expected);
    }
  });

  it("Lua files after the first one are read as well as the first", async () => {
    const text =
      'local function helper()\n  return 1\nend\n\nfunction M.run()\nend\n\ndescribe("cart", function()\n  it("adds", function()\n  end)\nend)\n';
    for (let i = 0; i < 12; i++) {
      // a damaged file in between must not spoil the next one either
      if (i % 3 === 1)
        await extractWithTreeSitter(
          `${ROOT}/bad.lua`,
          "function x( local = [[ ",
        );
      const r = await extractWithTreeSitter(`${ROOT}/a${i}.lua`, text);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(names(r.index), `file ${i}`).toEqual([
        "helper",
        "M.run",
        'describe("cart") callback',
        'it("adds") callback',
      ]);
      expect(r.index.hasSyntaxErrors, `file ${i}`).toBeFalsy();
    }
  });

  it("locals of an ordinary callback stay out of the index", async () => {
    const idx = await index(fakeIde({ "a.ts": TEXT }), "a.ts");
    expect(names(idx)).not.toContain("user");
    expect(names(idx)).not.toContain("local");
    expect(names(idx).join()).not.toContain("forEach");
  });
});

/** A class cut off by a syntax error before the method that is asked for. */
const BROKEN = `export class Service {
  broken( { {{
  build() {
    return 1;
  }
  use() { return this.build(); }
}

const later = widget('x', (a) => {
  return a;
`;

describe("recovery when extraction misses a name", () => {
  it("a damaged parse: reads the declaration itself, with read_file, bounded", async () => {
    const spy = vi.spyOn(readFile, "readFileImpl");
    const text = `${BROKEN}${"// filler\n".repeat(500)}`;
    const r = await readSymbol(fakeIde({ "b.ts": text }), {
      filepath: "b.ts",
      symbol: "Service.build",
    });
    expect(r.errorMessage).toBeUndefined();
    const { content, description } = r.contextItems[0];
    expect(content).toContain("return 1;");
    expect(content).not.toContain("filler");
    if (spy.mock.calls.length > 0) {
      expect(content).toContain("Status: FOUND at line 3");
      expect(spy.mock.calls[0][0]).toMatchObject({
        filepath: "b.ts",
        startLine: 3,
        endLine: 5,
      });
      expect(description).toContain("(lines 3-5)");
    }
  });

  // The next tests hand the lookup an index with a known gap, whatever the extractors can do.
  const withGap = (status: "partial" | "complete" | "error") => {
    vi.spyOn(symbolIndex, "load").mockImplementation(async (ide, uri, text) => {
      const lines = text!.split("\n");
      const idx = emptyIndex(uri, "typescript", lines.length, status, [
        "syntax tree did not report 1 declaration(s) that the language server did",
      ]);
      return { uri, content: text!, lines, index: idx };
    });
  };
  const FILE = `import x from 'y';
${"const pad = 1;\n".repeat(200)}wrap(settings, function build(
  a,
) {
  return a;
});
run(target);
${"const pad = 1;\n".repeat(200)}`;

  it("a declaration the parser never saw is found in the text and read with read_file", async () => {
    const text =
      "const x = {{{ ;\nfunction build() {\n  return 1;\n}\n" +
      "// filler\n".repeat(50);
    const parsed = await extractWithTreeSitter(`${ROOT}/b.ts`, text);
    // the premise: extraction misses it, so nothing below can come from the index
    expect(parsed.ok && names(parsed.index)).not.toContain("build");
    const spy = vi.spyOn(readFile, "readFileImpl");
    const r = await readSymbol(fakeIde({ "b.ts": text }), {
      filepath: "b.ts",
      symbol: "build",
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toMatchObject({
      filepath: "b.ts",
      startLine: 2,
      endLine: 4,
    });
    expect(r.contextItems[0].content).toContain("Status: FOUND at line 2");
    expect(r.contextItems[0].content).toContain("return 1;");
    expect(r.contextItems[0].content).not.toContain("filler");
  });

  it("an incomplete lookup is followed by a real read_file call in the same step", async () => {
    withGap("partial");
    const spy = vi.spyOn(readFile, "readFileImpl");
    const r = await readSymbol(fakeIde({ "c.ts": FILE }), {
      filepath: "c.ts",
      symbol: "build",
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toMatchObject({
      filepath: "c.ts",
      startLine: 202,
      endLine: 206,
    });
    const { content } = r.contextItems[0];
    expect(content).toContain("Status: FOUND at line 202");
    expect(content).toContain("return a;");
    expect(content).not.toMatch(/Use read_file/);
  });

  it("a name that is only used stays INCONCLUSIVE, with the source around it", async () => {
    withGap("partial");
    const spy = vi.spyOn(readFile, "readFileImpl");
    const r = await readSymbol(fakeIde({ "c.ts": FILE }), {
      filepath: "c.ts",
      symbol: "target",
    });
    expect(r.errorMessage).toBeUndefined();
    const { content } = r.contextItems[0];
    expect(content).toContain("Status: INCONCLUSIVE");
    expect(content).toContain("run(target);");
    const { startLine, endLine } = spy.mock.calls[0][0] as any;
    expect(startLine).toBeGreaterThan(190);
    expect(endLine - startLine).toBeLessThanOrEqual(80);
  });

  it("a name that is nowhere in the text is NOT_FOUND, even after partial extraction", async () => {
    withGap("partial");
    const r = await readSymbol(fakeIde({ "c.ts": FILE }), {
      filepath: "c.ts",
      symbol: "missingThing",
    });
    expect(r.contextItems[0].content).toContain(
      "Status: NOT_FOUND (the name is not written anywhere",
    );
  });

  it("without read_file the lines are named and no source is invented", async () => {
    withGap("partial");
    const spy = vi.spyOn(readFile, "readFileImpl");
    const r = await readSymbol(
      fakeIde({ "c.ts": FILE }),
      { filepath: "c.ts", symbol: "build" },
      TOOLS.filter((t) => t.function.name !== "read_file"),
    );
    expect(spy).not.toHaveBeenCalled();
    const { content } = r.contextItems[0];
    expect(content).toContain("read_file is not available");
    expect(content).toContain("lines 202-206");
    expect(content).not.toContain("return a;");
  });

  it("a read that fails is reported as such", async () => {
    withGap("partial");
    vi.spyOn(readFile, "readFileImpl").mockRejectedValue(new Error("gone"));
    const r = await readSymbol(fakeIde({ "c.ts": FILE }), {
      filepath: "c.ts",
      symbol: "build",
    });
    expect(r.contextItems[0].content).toContain("read_file failed: gone");
  });

  it("both extractors failing is an ERROR, not an unsupported file", async () => {
    const idx = reconcile(
      "file:///a.ts",
      "typescript",
      1,
      undefined,
      undefined,
      {
        lsp: { state: "unavailable", reason: "timed out", failed: true },
        ast: { state: "unavailable", reason: "parser failed", failed: true },
      },
    );
    expect(idx.status).toBe("error");
    withGap("error");
    const r = await readSymbol(fakeIde({ "c.ts": FILE }), {
      filepath: "c.ts",
      symbol: "target",
    });
    expect(r.contextItems[0].content).toContain("Status: ERROR");
    expect(r.contextItems[0].content).toContain("run(target);");
  });

  it("no incomplete extraction gives NOT_FOUND while the name is in the text", () => {
    for (const status of ["partial", "error", "unsupported"] as const) {
      const idx = emptyIndex("u", "x", 1, status, []);
      const s = statusOfMissing({
        index: idx,
        empty: false,
        imported: false,
        hits: [{ line: 0, kind: "use" }],
      });
      expect(s, status).not.toBe("NOT_FOUND");
    }
  });
});

describe("searching the text", () => {
  const kind = (line: string, name: string) =>
    searchSource([line], name).hits[0]?.kind;

  it("tells a line that introduces a name from one that uses it", () => {
    for (const [line, name] of [
      ["export async function load(a) {", "load"],
      ["  private async load(id: string): Promise<void> {", "load"],
      ["  load = async (id) => {", "load"],
      ["  load: function () {", "load"],
      ["def load(self):", "load"],
      ["func (s *Store) Load(id int) error {", "Load"],
      ["pub(crate) fn load() {}", "load"],
      ["class Load:", "Load"],
    ])
      expect(kind(line, name), line).toBe("declaration");
    for (const [line, name] of [
      ["describe('x', () => {", "describe"],
      ["  it.each(rows)('x', async (a) => {", "it"],
      ["  context 'x' do", "context"],
    ])
      expect(kind(line, name), line).toBe("block");
    for (const [line, name] of [
      ["  return load(id);", "load"],
      ["  // function load() {", "load"],
      ["  if (load(id)) {", "load"],
      ["import { load } from './x';", "load"],
      ["  this.load(id);", "load"],
    ])
      expect(kind(line, name), line).toBe("use");
    expect(kind("const loader = 1;", "load")).toBeUndefined();
  });

  it("ends a block where its indentation ends", () => {
    const lines = ["a(() => {", "  b;", "", "  c;", "});", "d;"];
    expect(blockAt(lines, 0)).toMatchObject({ start: 0, end: 4, cut: false });
    const py = ["def a():", "    b", "", "def c():"];
    expect(blockAt(py, 0)).toMatchObject({ end: 1 });
  });
});

it("read_file and read_symbol are both offered as agent tools", () => {
  const offered = TOOLS.map((t) => t.function.name);
  expect(offered).toEqual(expect.arrayContaining(["read_file", "read_symbol"]));
});
