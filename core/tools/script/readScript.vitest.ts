import * as fs from "node:fs";
import * as path from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "script-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = `${dir}/home`;
  nodeFs.mkdirSync(`${dir}/home`);
  return dir as string;
});

import { getBaseToolDefinitions } from "..";
import { walkDirCache } from "../../indexing/walkDir";
import { estimateTokens } from "../../util/tokenEstimate";
import { callBuiltInTool } from "../callTool";
import { buildSandboxForTests } from "../custom/testing";
import { grepSearchTool } from "../definitions/grepSearch";
import { runReadScriptTool } from "../definitions/readScript";
import { ideFor } from "../projectIndex/bench/corpora";
import { writeMonorepo } from "../projectIndex/bench/monorepo";
import { forgetIndexes } from "../projectIndex/projectIndex";
import { cancelReadScript, usableIn } from "./readScript";

const ROOT = path.join(tmp, "work");
const tools = [...getBaseToolDefinitions(), grepSearchTool];
let ide: any;
const extras = (more = {}): any => ({
  ide,
  tool: runReadScriptTool,
  config: { tools, selectedModelByRole: { chat: { contextLength: 65_536 } } },
  ...more,
});
const run = async (code: string, more = {}) => {
  const items = await callBuiltInTool(
    runReadScriptTool.function.name,
    { code },
    extras(more),
  );
  return items.map((i) => i.content).join("\n");
};
/** ripgrep's output, as the editor gives it. */
const search = (root: string) => async (q: string) => {
  const re = new RegExp(q, "i");
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs
      .readdirSync(d, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const at = path.join(d, e.name);
      if (e.isDirectory()) walk(at);
      else {
        const hits = fs
          .readFileSync(at, "utf8")
          .split("\n")
          .flatMap((l, i) => (re.test(l) ? [`${i + 1}:${l}`] : []));
        if (hits.length) out.push(`./${path.relative(root, at)}`, ...hits);
      }
    }
  };
  walk(root);
  return out.join("\n") || "No matches found";
};

beforeAll(() => {
  buildSandboxForTests(path.join(__dirname, "../.."), tmp);
  writeMonorepo(ROOT, 700);
});
beforeEach(() => {
  walkDirCache.invalidate();
  forgetIndexes();
  ide = { ...ideFor(ROOT), getSearchResults: search(ROOT) };
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("a script that only looks", () => {
  it("searches, follows imports and returns the answer alone", async () => {
    const text = await run(`
      const hits = await tools.search("OrderDetailsResponse");
      const files = [...new Set(hits.map((h) => h.path))].filter((p) => !p.includes("legacy"));
      const deep = await Promise.all(files.map(async (p) => ({ path: p, uses: await tools.imports(p) })));
      return { count: hits.length, deep };`);
    const answer = JSON.parse(text.split("\n\n")[0]);
    expect(answer.count).toBeGreaterThan(3);
    expect(
      answer.deep.find((d: any) => d.path.endsWith("orders.service.ts")).uses,
    ).toContain("packages/data/src/orders/order.repository.ts");
    expect(text).toMatch(
      /\(S\d+: \d+ lookups, \d+ characters, \d+ of them not shown/,
    );
  });

  it("every single result can still be had", async () => {
    const text = await run(`await tools.search("OrderEntity"); return 1;`);
    const id = /show="(S\d+\.1)"/.exec(text)![1];
    const [one] = await callBuiltInTool(
      "run_read_script",
      { show: id },
      extras(),
    );
    expect(one.content).toContain("packages/data/src/orders/order.entity.ts");
    await expect(
      callBuiltInTool("run_read_script", { show: "S999.1" }, extras()),
    ).rejects.toThrow("no result S999.1");
  });

  it("an error names the line of the script, and what was looked at", async () => {
    await expect(
      run(
        `const a = await tools.search("OrderEntity");\nreturn a.nothing.here;`,
      ),
    ).rejects.toThrow(/line 2[\s\S]*1 lookups/);
    await expect(
      run(`return await tools.read("no/such/file.ts")`),
    ).rejects.toThrow(/no\/such\/file/);
  });
});

describe("it can do no more than the model", () => {
  it("only reading tools, by the settings of the user", async () => {
    const names = usableIn(tools).map((t) => t.function.name);
    for (const no of [
      "run_terminal_command",
      "multi_edit",
      "create_new_file",
      "apply_patch",
      "run_tests",
      "web_search",
      "change_capability",
      "run_read_script",
      "save_task_state",
      "ask_user",
    ]) {
      expect(names).not.toContain(no);
      await expect(run(`return await tools.call("${no}", {})`)).rejects.toThrow(
        /not allowed|cannot be used|needs the user's approval/,
      );
    }
    await expect(
      run(`return await tools.search("x")`, {
        toolPolicies: { grep_search: "disabled" },
      }),
    ).rejects.toThrow("switched off");
    await expect(
      run(`return await tools.search("x")`, {
        toolPolicies: { grep_search: "allowedWithPermission" },
      }),
    ).rejects.toThrow("approval");
  });

  it.each([
    [
      "a way out over constructors",
      `return tools.search.constructor.constructor("return process")().env`,
    ],
    ["modules", `return await import("node:fs")`],
    ["require", `return require("fs")`],
    ["the network", `return await fetch("http://127.0.0.1")`],
    ["files directly", `return await context.readFile("package.json")`],
    ["writing", `return await context.writeFile("a.txt", "x")`],
    ["programs", `return await context.run("ls", [])`],
    ["secrets", `return await tools.read(".env")`],
    ["places outside", `return await tools.read("../../etc/passwd")`],
    [
      "closing the wrapper",
      `})(); await context.writeFile("a.txt", "x"); (async () => {`,
    ],
  ])("not: %s", async (_, code) => {
    fs.writeFileSync(path.join(ROOT, ".env"), "TOKEN=abc123secret\n");
    const text = await run(code).catch((e) => `failed: ${e.message}`);
    expect(text).not.toMatch(/abc123secret|root:x/);
    expect(text).toMatch(/failed|returned nothing|undefined/);
    expect(fs.existsSync(path.join(ROOT, "a.txt"))).toBe(false);
  });

  it("not without end: calls, time and results are limited", async () => {
    await expect(
      run(
        `for (let i = 0; i < 100; i++) await tools.imports("package.json").catch((e) => { if (/more than/.test(e)) throw e; });`,
      ),
    ).rejects.toThrow("more than 60 calls");
    const long = await run(`return "x".repeat(200000)`);
    expect(estimateTokens(long)).toBeLessThan(65_536 / 8);
    expect(long).toContain("[Cut:");
  });

  it("Stop ends it and what it has called", async () => {
    let ended = false;
    ide.getSearchResults = () => new Promise(() => {});
    const p = run(`return await tools.search("x")`, {
      toolCallId: "stop-me",
    }).catch((e) => {
      ended = true;
      return e.message;
    });
    await new Promise((r) => setTimeout(r, 1500));
    expect(ended).toBe(false);
    cancelReadScript("stop-me");
    expect(await p).toMatch(/cancelled/);
  });

  it("is off until the user switches it on", () => {
    expect(runReadScriptTool.defaultToolPolicy).toBe("disabled");
    expect(runReadScriptTool.readonly).toBe(true);
  });
});
