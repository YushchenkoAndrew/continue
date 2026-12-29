import { describe, expect, it } from "vitest";
import { estimateTokens } from "../../util/tokenEstimate";
import { fileOutlineImpl } from "./fileOutline";
import { readCurrentlyOpenFileImpl } from "./readCurrentlyOpenFile";
import { readFileImpl } from "./readFile";

const ROOT = "file:///w";
const many = (n: number, f: (i: number) => string[]) =>
  Array.from({ length: n }, (_, i) => f(i)).flat();

const SPEC = [
  "import { client } from '../support/client';",
  "",
  "describe('Requests (e2e)', () => {",
  ...many(6, (g) => [
    `  describe('list, group ${g}', () => {`,
    ...many(9, (i) => [
      `    it('lists requests of page ${g}-${i}', async () => {`,
      `      const list = await client.get('/v1/requests?page=${g}${i}&size=20&sort=createdAt');`,
      "      expect(list.status).toBe(200);",
      `      expect(list.body.meta).toMatchObject({ page: ${i}, size: 20 });`,
      "    });",
      "",
    ]),
    "  });",
    "",
  ]),
  "  it('returns the details of a request', async () => {",
  "    expect(1).toBe(1);",
  "  });",
  "});",
].join("\n");
const SERVICE = [
  "import { Repository } from './repository';",
  "",
  "export class OrdersService {",
  ...many(60, (i) => [
    `  async settleBatch${i}(size: number) {`,
    `    const rows = await this.db.query('settle_${i}', { size, archived: false });`,
    "    if (rows.length === 0) {",
    `      throw new Error('no rows for batch ${i}');`,
    "    }",
    "    return rows;",
    "  }",
    "",
  ]),
  "}",
].join("\n");
const FILES: Record<string, string> = {
  "test/requests.e2e-spec.ts": SPEC,
  "src/orders.service.ts": SERVICE,
  "src/small.ts": "export const a = 1;\n",
  "src/seed.ts": `export const seed = {\n${many(400, (i) => [`  column_${i}: 'value ${i}',`]).join("\n")}\n};\n`,
  "notes.md": `# Notes\n\n## Setup\n${"text about it. ".repeat(400)}\n\n## Use\n${"more of it. ".repeat(900)}\n`,
  "src/legacy.xyz": many(200, (i) => [
    `function legacy${i}(a, b) {`,
    "  return combine(a, b, lookup(a), lookup(b));",
    "}",
    "",
  ]).join("\n"),
};
const extras = (config = {}, open?: string): any => ({
  config: {
    contextBudget: config,
    selectedModelByRole: { chat: { contextLength: 32_768 } },
  },
  ide: {
    getWorkspaceDirs: async () => [ROOT],
    fileExists: async (u: string) => u.replace(`${ROOT}/`, "") in FILES,
    readFile: async (u: string) => FILES[u.replace(`${ROOT}/`, "")],
    getIdeInfo: async () => ({ remoteName: "local" }),
    getCurrentFile: async () =>
      open && { path: `${ROOT}/${open}`, contents: FILES[open] },
  },
});
const read = async (args: object, config = {}) =>
  (await readFileImpl(args, extras(config)))[0];

describe("reading a file that is too long", () => {
  it("gives its outline: size, version, imports, groups of tests with their lines", async () => {
    const r = await read({ filepath: "test/requests.e2e-spec.ts" });
    const total = SPEC.split("\n").length;
    expect(r.description).toBe("Outline of test/requests.e2e-spec.ts");
    expect(r.content).toMatch(
      new RegExp(
        `${total} lines, about \\d+ tokens \\(estimated\\), version \\w{8}`,
      ),
    );
    expect(r.content).toContain("Outline: complete");
    expect(r.content).toContain("Imports: ../support/client");
    expect(r.content).toContain(`3-${total} test group Requests (e2e)`);
    expect(r.content).toContain(
      `${total - 3}-${total - 1} test returns the details of a request`,
    );
    expect(r.content).toContain("read_file with startLine and endLine");
    expect(estimateTokens(r.content)).toBeLessThan(3000);
    // the outline of the same file by the other tool is the same
    const [o] = await fileOutlineImpl(
      { filepath: "test/requests.e2e-spec.ts", query: "details" },
      extras(),
    );
    expect(o.content).toContain(
      `${total - 3}-${total - 1} test returns the details of a request`,
    );
  });

  it("asking for the lines from an outline gives exactly those", async () => {
    const r = await read({ filepath: "src/orders.service.ts" });
    const [, a, b] = /(\d+)-(\d+) method settleBatch31/.exec(r.content)!;
    const lines = await read({
      filepath: "src/orders.service.ts",
      startLine: Number(a),
      endLine: Number(b),
    });
    expect(lines.content).toContain("async settleBatch31(");
    expect(lines.content).not.toContain("settleBatch30");
    expect(lines.content).not.toContain("settleBatch32");
    expect(lines.content).toMatch(/\[lines \d+-\d+ of 484; version \w{8}\]/);
  });

  it("a range that cuts through a function takes it whole", async () => {
    const r = await read({
      filepath: "src/orders.service.ts",
      startLine: 14,
      endLine: 21,
    });
    // from the start of the second method to the end of the third
    expect(r.description).toBe("src/orders.service.ts (lines 12-26)");
    expect(r.content).toContain("async settleBatch1(");
  });

  it("a range is limited by its tokens and says where to go on", async () => {
    const r = await read({
      filepath: "src/orders.service.ts",
      startLine: 1,
      endLine: 400,
    });
    expect(estimateTokens(r.content)).toBeLessThan(3200);
    const next = Number(/Continue with startLine=(\d+)/.exec(r.content)![1]);
    const more = await read({
      filepath: "src/orders.service.ts",
      startLine: next,
    });
    expect(more.content.trimStart().startsWith(`${next}| `)).toBe(true);
  });

  it("where an outline leads nowhere the lines are given as far as they fit", async () => {
    const r = await read({ filepath: "src/seed.ts" });
    expect(r.content).toContain("column_0: 'value 0'");
    expect(r.content).toContain("Continue with startLine=");
  });

  it("a language nobody knows gets a partial outline, marked as such; text its headings", async () => {
    const r = await read({ filepath: "src/legacy.xyz" });
    expect(r.content).toContain("Outline: PARTIAL, there may be more");
    expect(r.content).toContain("read from the text by patterns");
    expect(r.content).toContain("5-7 function legacy1");
    const md = await read({ filepath: "notes.md" }, { wholeFile: 1000 });
    expect(md.content).toContain("  6-7 section Use");
  });

  it("small files are returned whole, and the budget can be set", async () => {
    expect((await read({ filepath: "src/small.ts" })).content).toContain(
      "1| export const a = 1;\n[lines 1-1 of 1; version",
    );
    const whole = await read(
      { filepath: "src/orders.service.ts" },
      { result: 9000, wholeFile: 9000 },
    );
    expect(whole.description).toBe("src/orders.service.ts (lines 1-484)");
    const before = await read(
      { filepath: "src/orders.service.ts" },
      { off: ["results"] },
    );
    expect(before.content).toContain("1| import { Repository }");
  });

  it("the file that is open is treated the same way", async () => {
    const [r] = await readCurrentlyOpenFileImpl(
      {},
      extras({}, "src/orders.service.ts"),
    );
    expect(r.description).toBe("Outline of src/orders.service.ts");
  });
});
