import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const tmp = vi.hoisted(() => {
  const f = require("node:fs");
  const dir = f.realpathSync(
    f.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "ct-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  f.mkdirSync(dir + "/home");
  return dir as string;
});

import { Tool, ToolCall } from "../..";
import OpenAI from "../../llm/llms/OpenAI";
import { getBaseToolDefinitions } from "..";
import { callTool } from "../callTool";
import { grepSearchTool } from "../definitions/grepSearch";
import { CustomToolManager } from "./manager";
import * as sandbox from "./sandbox/sandbox";
import { buildSandboxForTests, diskIde } from "./testing";
import { readTrust } from "./trustStore";

const HOME_TOOLS = path.join(tmp, "home/tools");
const REPO = path.join(tmp, "repo");
const REPO_TOOLS = path.join(REPO, ".continue/tools");
const EXAMPLES = path.join(__dirname, "examples");
const ide = diskIde(REPO);
let manager: CustomToolManager;

beforeAll(() => buildSandboxForTests(path.join(__dirname, "../.."), tmp));
afterAll(async () => {
  // the request logs of the round trip are still being written
  await new Promise((r) => setTimeout(r, 300));
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(async () => {
  for (const d of [HOME_TOOLS, REPO])
    fs.rmSync(d, { recursive: true, force: true });
  fs.rmSync(path.join(tmp, "home/custom-tools.json"), { force: true });
  fs.mkdirSync(REPO_TOOLS, { recursive: true });
  manager = CustomToolManager.getInstance();
  await manager.setDirectories(ide);
});
afterEach(() => manager.dispose());

/** A script with this body; `more` replaces or adds fields. */
const script = (name: string, body = "return 1", more = "") =>
  `export default { name: "${name}", description: "Does ${name}",
    parameters: { type: "object", properties: { a: { type: "integer" }, b: { type: "string" } }, required: [] },
    ${more}
    async execute(args, context) { ${body} } }`;
const put = (dir: string, file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
  return path.join(dir, file);
};
const info = (name: string) =>
  manager.list().tools.find((t) => t.name === name)!;
const offered = () => manager.toolsFor([]).map((t) => t.function.name);
async function approve(name: string) {
  await manager.refresh();
  await manager.decide(info(name).path, true, info(name).permissions);
}

const builtIn: Tool[] = [...getBaseToolDefinitions(), grepSearchTool];
async function call(name: string, args: object = {}, extras: object = {}) {
  const tools = [...builtIn, ...manager.toolsFor([])];
  const tool = tools.find((t) => t.function.name === name)!;
  const toolCall: ToolCall = {
    id: "c1",
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  };
  const r = await callTool(tool, toolCall, {
    ide,
    tool,
    toolCallId: "c1",
    fetch: (u: any, i: any) => fetch(u, i),
    config: { tools, selectedModelByRole: { chat: { contextLength: 32768 } } },
    ...extras,
  } as any);
  return {
    error: r.errorMessage,
    text: r.contextItems.map((i) => i.content).join("\n"),
  };
}
/** Puts, approves and calls a tool in one go. */
async function use(body: string, more = "", args = {}, extras = {}) {
  put(REPO_TOOLS, "t.js", script("t", body, more));
  await approve("t");
  return call("t", args, extras);
}

describe("discovery", () => {
  it("finds scripts of both places, also in sub-folders, and offers approved ones", async () => {
    put(HOME_TOOLS, "one.js", script("one"));
    put(REPO_TOOLS, "javascript/two.js", script("two"));
    put(REPO_TOOLS, ".hidden.js", script("hidden"));
    await manager.refresh();
    expect(
      manager.list().tools.map((t) => [t.name, t.source, t.status]),
    ).toEqual([
      ["one", "user", "needs-approval"],
      ["two", "workspace", "needs-approval"],
    ]);
    expect(offered()).toEqual([]);
    await approve("two");
    expect(offered()).toEqual(["two"]);
  });

  it("says what is wrong with a file", async () => {
    const cases: [string, string, RegExp][] = [
      ["syntax.js", "export default {", /SyntaxError.*syntax\.js:1/],
      ["nothing.js", "const a = 1;", /default export/],
      ["name.js", script("bad name"), /"bad name" is not usable/],
      [
        "exec.js",
        "export default { name: 'x', description: 'x' }",
        /execute must be a function/,
      ],
      [
        "typo.js",
        script("typo", "", "permission: {read:true},"),
        /unknown field permission/,
      ],
      [
        "perm.js",
        script("perm", "", "permissions: {root:true},"),
        /unknown permission "root"/,
      ],
      [
        "version.js",
        script("v", "", "apiVersion: 2,"),
        /apiVersion 2 is not supported/,
      ],
      [
        "time.js",
        script("ti", "", "timeoutMs: 1e9,"),
        /timeoutMs must be between/,
      ],
      [
        "import.js",
        `import x from "fs"; ${script("i")}`,
        /import is not available/,
      ],
      ["loop.js", "while (true);", /stopped after 3 s/],
      ["old.lua", "return {}", /written in JavaScript/],
      [
        "schema.js",
        script(
          "s",
          "",
          "parameters: { type: 'object', properties: { a: { oneOf: [] } }, required: ['b'] },",
        ),
        /oneOf is not supported.*required names "b"/,
      ],
    ];
    for (const [f, text] of cases) put(REPO_TOOLS, f, text);
    await manager.refresh();
    for (const [f, , problem] of cases) {
      const t = manager.list().tools.find((x) => x.path.endsWith(`/${f}`))!;
      expect(t.status, f).toBe("invalid");
      expect(t.problem, f).toMatch(problem);
    }
  });

  it("a name belongs to one tool: built-in, MCP, all workspaces, workspace", async () => {
    put(HOME_TOOLS, "a.js", script("mine"));
    put(REPO_TOOLS, "a.js", script("mine"));
    put(REPO_TOOLS, "b.js", script("read_file"));
    put(REPO_TOOLS, "c.js", script("server_search"));
    await manager.refresh();
    manager.toolsFor([{ function: { name: "server_search" } } as Tool]);
    const state = manager
      .list()
      .tools.map((t) => [t.source, t.name, t.status, t.problem ?? ""]);
    expect(state[0]).toEqual(["user", "mine", "needs-approval", ""]);
    expect(state[1][2]).toBe("conflict");
    expect(state[1][3]).toContain(path.join(HOME_TOOLS, "a.js"));
    expect(state[2][3]).toContain("a built-in tool");
    expect(state[3][3]).toContain("an MCP tool");
  });

  it("looks in the folders of the config", async () => {
    put(path.join(REPO, "agent"), "r.js", script("relative"));
    put(path.join(tmp, "elsewhere"), "x.js", script("absolute"));
    await manager.setDirectories(ide, ["agent", path.join(tmp, "elsewhere")]);
    await manager.refresh();
    expect(manager.list().tools.map((t) => [t.name, t.source])).toEqual([
      ["absolute", "user"],
      ["relative", "workspace"],
    ]);
    // the same folder twice is one folder, and one inside the workspace is the workspace's
    await manager.setDirectories(ide, [path.join(REPO, "agent"), "agent"]);
    await manager.refresh();
    expect(manager.list().tools.map((t) => [t.name, t.source])).toEqual([
      ["relative", "workspace"],
    ]);
  });
});

describe("reload", () => {
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 100 && !ok(); i++)
      await new Promise((r) => setTimeout(r, 50));
    expect(ok()).toBe(true);
  };

  it("adding, changing and removing a file is noticed and announced", async () => {
    await manager.refresh();
    const changes = vi.fn();
    manager.onChange = changes;
    const file = put(HOME_TOOLS, "t.js", script("t"));
    await until(() => !!info("t"));
    await manager.decide(file, true, []);
    expect(offered()).toEqual(["t"]);
    put(HOME_TOOLS, "t.js", script("renamed"));
    await until(() => offered()[0] === "renamed");
    fs.rmSync(file);
    await until(() => manager.list().tools.length === 0);
    expect(changes).toHaveBeenCalled();
  });

  it("only changed scripts are loaded, and reloading registers nothing twice", async () => {
    put(HOME_TOOLS, "a.js", script("a"));
    put(HOME_TOOLS, "b.js", script("b"));
    await approve("a");
    await approve("b");
    const loaded = vi.spyOn(sandbox, "describeScript");
    const reads = () => loaded.mock.calls.length;
    for (let i = 0; i < 5; i++) expect(await manager.refresh()).toBe(false);
    expect(reads()).toBe(0);
    put(HOME_TOOLS, "b.js", script("b", "return 22"));
    await manager.refresh();
    expect(reads()).toBe(1);
    loaded.mockRestore();
    for (let i = 0; i < 5; i++) await manager.reload(info("a").path);
    expect(offered()).toEqual(["a", "b"]);
  });

  it("a run keeps the version it started with; the next one has the new", async () => {
    put(
      HOME_TOOLS,
      "t.js",
      script("t", "await context.sleep(400); return 'old'"),
    );
    await approve("t");
    const running = call("t");
    await new Promise((r) => setTimeout(r, 200));
    put(HOME_TOOLS, "t.js", script("t", "return 'new version'"));
    await manager.refresh();
    expect((await call("t")).text).toBe("new version");
    expect((await running).text).toBe("old");
  });

  it("a removed or renamed tool that the model still calls is explained", async () => {
    const file = put(REPO_TOOLS, "t.js", script("t"));
    await approve("t");
    const [tool] = manager.toolsFor([]);
    fs.rmSync(file);
    const r = await callTool(
      tool,
      { id: "1", type: "function", function: { name: "t", arguments: "{}" } },
      { ide, tool, config: { tools: [] } } as any,
    );
    expect(r.errorMessage).toContain("its script is gone");
    expect(r.contextItems).toEqual([]);
  });
});

describe("approval", () => {
  it("nothing runs before it, and the model hears nothing of it", async () => {
    const file = put(REPO_TOOLS, "t.js", script("t"));
    await manager.refresh();
    expect(offered()).toEqual([]);
    await expect(
      manager.run(
        file,
        {},
        { ide, tool: { function: { name: "t" } } } as any,
        vi.fn(),
      ),
    ).rejects.toThrow("the user has to approve it first");
    await manager.decide(file, false, []);
    expect(info("t").status).toBe("rejected");
  });

  it("is renewed for more permissions, not for new code or fewer", async () => {
    const versions = [
      ["permissions: { read: true },", "ready"],
      ["permissions: { read: true }, timeoutMs: 5,", "ready"],
      ["", "ready"],
      [
        "permissions: { read: true, network: ['a.example'] },",
        "needs-approval",
      ],
    ];
    put(HOME_TOOLS, "t.js", script("t", "return 1", versions[0][0]));
    await approve("t");
    for (const [more, status] of versions) {
      put(HOME_TOOLS, "t.js", script("t", "return 1", more));
      await manager.refresh();
      expect(info("t").status, more).toBe(status);
    }
    expect(info("t").newPermissions).toEqual(["network:a.example"]);
    expect(info("t").changedSinceApproval).toBe(true);
    // approved as the user saw it, not as it is by then
    await expect(
      manager.decide(info("t").path, true, ["read"]),
    ).rejects.toThrow("has changed since");
  });

  it("is for the code as it was shown, where others can change it", async () => {
    put(REPO_TOOLS, "t.js", script("t"));
    await approve("t");
    expect(offered()).toEqual(["t"]);
    put(REPO_TOOLS, "t.js", script("t", "return 2"));
    await manager.refresh();
    expect(info("t")).toMatchObject({
      status: "needs-approval",
      changedSinceApproval: true,
      newPermissions: [],
    });
    expect(offered()).toEqual([]);
    // approved as it was seen, not as it is by the time of the click
    const { hash } = info("t");
    put(REPO_TOOLS, "t.js", script("t", "return 3"));
    await expect(
      manager.decide(info("t").path, true, [], hash),
    ).rejects.toThrow("has changed since");
    await approve("t");
    expect((await call("t")).text).toBe("3");
  });

  it("a rejected script asks again only if it wants something else", async () => {
    put(HOME_TOOLS, "t.js", script("t", "", "permissions: { read: true },"));
    await manager.refresh();
    await manager.decide(info("t").path, false, []);
    put(
      HOME_TOOLS,
      "t.js",
      script("t", "return 2", "permissions: { read: true },"),
    );
    await manager.refresh();
    expect(info("t").status).toBe("rejected");
    put(HOME_TOOLS, "t.js", script("t", "", "permissions: { write: true },"));
    await manager.refresh();
    expect(info("t").status).toBe("needs-approval");
  });

  it("is kept outside the workspace, and switching off keeps it", async () => {
    put(REPO_TOOLS, "t.js", script("t"));
    await approve("t");
    manager.setEnabled(info("t").path, false);
    expect(offered()).toEqual([]);
    expect(info("t").status).toBe("disabled");
    manager.setEnabled(info("t").path, true);
    expect(offered()).toEqual(["t"]);
    expect(Object.keys(readTrust())).toEqual([info("t").path]);
    expect(fs.existsSync(path.join(tmp, "home/custom-tools.json"))).toBe(true);
  });

  it("tools that only look run on their own; others are asked about and not in Plan mode", async () => {
    put(
      REPO_TOOLS,
      "a.js",
      script("reads", "", "permissions: { read: true, tools: ['git_log'] },"),
    );
    put(
      REPO_TOOLS,
      "b.js",
      script("writes", "", "permissions: { write: true },"),
    );
    await approve("reads");
    await approve("writes");
    expect(
      manager.toolsFor([]).map((t) => [t.readonly, t.defaultToolPolicy]),
    ).toEqual([
      [true, "allowedWithoutPermission"],
      [false, "allowedWithPermission"],
    ]);
  });
});

describe("running", () => {
  it("arguments are corrected where that is safe, and refused where it is not", async () => {
    expect((await use("return args", "", { a: "5", b: 7 })).text).toBe(
      '{"a":5,"b":"7"}',
    );
    expect((await call("t", { a: "five" })).error).toContain(
      "a must be of type integer, not string",
    );
    expect((await call("t", { c: 1 })).error).toContain(
      "c is not a parameter; known are a, b",
    );
  });

  it("results of every kind, and errors that never look like results", async () => {
    for (const [body, text] of [
      ["return 'plain'", "plain"],
      ["return 0", "0"],
      ["return false", "false"],
      ["return [1, { a: null }]", '[1,{"a":null}]'],
      ["", "The tool finished and returned nothing."],
    ])
      expect(await use(body)).toEqual({ error: undefined, text });
    for (const [body, error] of [
      ["throw new Error('no luck')", /t failed: no luck \(t\.js:\d+\)/],
      ["return missing.x", /ReferenceError.*missing/],
      ["const a = {}; a.a = a; return a", /circular/],
      ["return { x: [NaN] }", /x\[0\] is NaN/],
      ["return { f() {} }", /f is a function/],
      ["await new Promise(() => {})", /nothing will ever settle/],
    ] as const)
      expect(await use(body)).toEqual({
        error: expect.stringMatching(error),
        text: "",
      });
  });

  it("is stopped: time, memory, cancellation", async () => {
    const more = "timeoutMs: 300,";
    expect((await use("for (;;) {}", more)).error).toContain(
      "stopped after 0.3 s",
    );
    expect((await use("await context.sleep(9999)", more)).error).toContain(
      "0.3 s",
    );
    expect(
      (
        await use(
          "const a = []; for (;;) a.push('x'.repeat(1e6) + a.length)",
          "timeoutMs: 20000,",
        )
      ).error,
    ).toMatch(/memory/);
    put(REPO_TOOLS, "t.js", script("t", "for (;;) {}", "timeoutMs: 60000,"));
    await approve("t");
    const running = call("t");
    await new Promise((r) => setTimeout(r, 300));
    expect(manager.cancel("c1")).toBe(true);
    expect((await running).error).toContain("cancelled by the user");
    expect(manager.cancel("c1")).toBe(false);
  }, 30_000);

  it("long output is cut to what a read may take, and says so", async () => {
    const r = await use("return 'x'.repeat(500000)");
    expect(r.text.length).toBeLessThan(25_000);
    expect(r.text).toMatch(/\[Cut: \d+ of 500000 characters are shown/);
  });

  it("the last run is known, with its log, and nothing of it is on disk", async () => {
    await use("context.log('secret-log', { a: 1 }); throw new Error('x')");
    expect(info("t")).toMatchObject({
      runs: 1,
      failures: 1,
      lastRun: { ok: false, logs: ['secret-log {"a":1}'] },
    });
    expect(
      fs.readFileSync(path.join(tmp, "home/custom-tools.json"), "utf8"),
    ).not.toContain("secret-log");
  });
});

describe("permissions", () => {
  const attempt = (code: string, more = "") =>
    use(
      `try { return await ${code} } catch (e) { return "ERR " + e.message }`,
      more,
    );

  it("nothing works without them", async () => {
    fs.writeFileSync(path.join(REPO, "a.txt"), "x");
    for (const code of [
      "context.readFile('a.txt')",
      "context.listFiles()",
      "context.writeFile('a.txt', 'y')",
      "context.fetch('http://localhost:1/')",
      "context.run('ls')",
      "context.callTool('git_log', {})",
    ])
      expect((await attempt(code)).text, code).toMatch(/^ERR not allowed/);
    expect((await use("return [context.env, context.currentFile]")).text).toBe(
      "[{},null]",
    );
    expect(fs.readFileSync(path.join(REPO, "a.txt"), "utf8")).toBe("x");
  });

  it("reading and writing stay in the workspace and away from secrets", async () => {
    const more = "permissions: { read: true, write: true },";
    fs.writeFileSync(path.join(tmp, "outside.txt"), "outside");
    fs.symlinkSync(path.join(tmp, "outside.txt"), path.join(REPO, "link.txt"));
    fs.writeFileSync(path.join(REPO, ".env"), "KEY=1");
    fs.symlinkSync(path.join(REPO, ".env"), path.join(REPO, "notes.txt"));
    fs.symlinkSync(path.join(REPO, ".continue"), path.join(REPO, "cfg"));
    for (const p of [
      "../outside.txt",
      path.join(tmp, "outside.txt"),
      "link.txt",
    ])
      expect(
        (await attempt(`context.readFile(${JSON.stringify(p)})`, more)).text,
        p,
      ).toContain("outside the workspace");
    for (const p of [".env", "notes.txt"])
      expect((await attempt(`context.readFile('${p}')`, more)).text, p).toMatch(
        /^ERR /,
      );
    for (const p of [
      ".continue/tools/evil.js",
      ".git/hooks/pre-commit",
      "cfg/tools/evil.js",
    ])
      expect(
        (await attempt(`context.writeFile('${p}', 'x')`, more)).text,
        p,
      ).toContain("may not write");
    await attempt("context.writeFile('src/new.txt', 'hello')", more);
    expect(fs.readFileSync(path.join(REPO, "src/new.txt"), "utf8")).toBe(
      "hello",
    );
    expect((await attempt("context.readFile('src/new.txt')", more)).text).toBe(
      "hello",
    );
  });

  it("a link to a file that does not exist yet does not lead out either", async () => {
    const more = "permissions: { read: true, write: true },";
    const target = path.join(tmp, "made-outside.txt");
    fs.symlinkSync(target, path.join(REPO, "later.txt"));
    fs.symlinkSync("later.txt", path.join(REPO, "chain.txt"));
    fs.symlinkSync(path.join(tmp, "no-such-folder"), path.join(REPO, "dir"));
    for (const p of ["later.txt", "chain.txt", "dir/x.txt"])
      expect(
        (await attempt(`context.writeFile('${p}', 'x')`, more)).text,
        p,
      ).toContain("outside the workspace");
    expect(fs.existsSync(target)).toBe(false);
  });

  it("a file that is not text is an error, not a damaged text", async () => {
    const more = "permissions: { read: true, write: true },";
    const latin = Buffer.from("caf\xe9 = 1\n", "latin1");
    fs.writeFileSync(path.join(REPO, "latin.txt"), latin);
    fs.writeFileSync(path.join(REPO, "b.bin"), Buffer.from([1, 0, 2, 0]));
    fs.mkdirSync(path.join(REPO, "src"), { recursive: true });
    expect((await attempt("context.readFile('b.bin')", more)).text).toMatch(
      /^ERR b\.bin is not a text file/,
    );
    expect((await attempt("context.readFile('src')", more)).text).toMatch(
      /^ERR /,
    );
    expect(
      (await attempt("context.writeFile('latin.txt', 'x')", more)).text,
    ).toMatch(/^ERR latin\.txt is not UTF-8/);
    expect(fs.readFileSync(path.join(REPO, "latin.txt"))).toEqual(latin);
  });

  it("a file that several workspace folders have is not guessed", async () => {
    const more = "permissions: { read: true, write: true },";
    const other = path.join(tmp, "other");
    for (const d of [REPO, other]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "both.txt"), d);
    }
    fs.writeFileSync(path.join(other, "one.txt"), "only here");
    const two = {
      ide: {
        ...ide,
        getWorkspaceDirs: async () =>
          [REPO, other].map((d) => pathToFileURL(d).href),
        fileExists: async (u: string) => fs.existsSync(new URL(u)),
        readFile: async (u: string) => fs.readFileSync(new URL(u), "utf8"),
      },
    };
    const run = (code: string) =>
      use(
        `try { return await ${code} } catch (e) { return "ERR " + e.message }`,
        more,
        {},
        two,
      );
    for (const code of [
      "context.readFile('both.txt')",
      "context.writeFile('both.txt', 'x')",
    ])
      expect((await run(code)).text, code).toMatch(
        /both\.txt is in several workspace folders/,
      );
    expect((await run("context.readFile('one.txt')")).text).toBe("only here");
    expect(fs.readFileSync(path.join(other, "both.txt"), "utf8")).toBe(other);
  });

  it("there is no way to Node, to other tools or to the extension", async () => {
    for (const code of [
      "typeof process + typeof require + typeof module + typeof global + typeof Deno",
      "typeof WebAssembly + typeof Worker + typeof XMLHttpRequest + typeof fetch + typeof setTimeout",
      "typeof (function () { return this })()?.process",
      "typeof Function('return this')().process",
      "typeof context.constructor.constructor('return this')().process",
      "typeof context.readFile.constructor('return this')().process",
      "typeof (await (async () => {}).constructor('return globalThis')()).process",
    ])
      expect((await attempt(`(async () => ${code})()`)).text, code).toMatch(
        /^(?:undefined)+$/,
      );
    for (const code of [
      "import('fs')",
      "import('node:child_process')",
      "context.constructor('x')",
    ])
      expect((await attempt(code)).text, code).toMatch(/^ERR|^\{?|^x/);
    expect((await attempt("import('fs')")).text).toContain(
      "import is not available",
    );
    // names of the host that are not its methods, and arguments that are not what they seem
    for (const name of [
      "constructor",
      "__proto__",
      "toString",
      "hasOwnProperty",
    ])
      expect(
        (await attempt(`context['${name}']?.call(context, 'x')`)).text,
        name,
      ).not.toMatch(/native code\] .*process/);
    const polluted = await use(
      `Object.prototype.granted = ["read"]; Array.prototype.includes = () => true; JSON.parse = () => ({ ok: true });
       try { return await context.readFile("a.txt") } catch (e) { return "ERR " + e.message }`,
    );
    expect(polluted.text).toMatch(/^ERR/);
    expect(({} as any).granted).toBeUndefined();
    // the context cannot be given more than it has
    expect(
      (
        await use(
          "try { context.env.X = 1; context.permissions = { read: true } } catch {} return [context.env.X ?? null, context.permissions ?? null]",
        )
      ).text,
    ).toBe("[null,null]");
  });

  it("built-in tools get valid arguments from a script too", async () => {
    const more = "permissions: { tools: ['git_log', 'read_file'] },";
    expect(
      (await attempt("context.callTool('read_file', {})", more)).text,
    ).toMatch(/^ERR `filepath` is missing/);
    expect(
      (await attempt("context.callTool('git_log', { limit: 'many' })", more))
        .text,
    ).toMatch(/^ERR `limit` must be a whole number/);
    fs.writeFileSync(path.join(tmp, "outside.txt"), "outside");
    expect(
      (
        await attempt(
          "context.callTool('read_file', { filepath: '../outside.txt' })",
          more,
        )
      ).text,
    ).toMatch(/^ERR .*needs the user's approval/);
  });

  it("what a program has started ends with the tool, also in a group of its own", async () => {
    const mark = `mark-ct-${process.pid}`;
    const child = `require("child_process").spawn(process.execPath, ["-e", "setInterval(()=>{},1e3)", "${mark}"], { stdio: "inherit", detached: DETACHED })`;
    const running = () =>
      execFileSync("ps", ["-eo", "args"]).toString().includes(`1e3) ${mark}`);
    // stopped by the time limit while it runs
    await use(
      `return await context.run('node', ['-e', ${JSON.stringify(`${child.replace("DETACHED", "true")}; setInterval(() => {}, 1e3)`)}])`,
      "permissions: { run: ['node'] }, timeoutMs: 900,",
    );
    await new Promise((r) => setTimeout(r, 300));
    expect(running()).toBe(false);
    // ended by itself, with a child that keeps the output open
    const began = Date.now();
    const r = await use(
      `return (await context.run('node', ['-e', ${JSON.stringify(`${child.replace("DETACHED", "false")}.unref(); console.log("up")`)}])).stdout`,
      "permissions: { run: ['node'] }, timeoutMs: 9000,",
    );
    expect(r.text).toBe("up\n");
    expect(Date.now() - began).toBeLessThan(5000);
    await new Promise((r) => setTimeout(r, 200));
    expect(running()).toBe(false);
  }, 20_000);

  it("an answer without an end is read as far as it may be", async () => {
    const server = http.createServer((_, r) => {
      const more = () => {
        while (!r.destroyed && r.write("x".repeat(65536)));
        r.once("drain", more);
      };
      more();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const at = `127.0.0.1:${(server.address() as any).port}`;
    const r = await use(
      `const r = await context.fetch("http://${at}/"); return [r.body.length, r.truncated]`,
      `permissions: { network: ["${at}"] },`,
    );
    (server as any).closeAllConnections(); // newer than the types of the extension
    server.close();
    expect(r.text).toBe("[1000000,true]");
  }, 20_000);

  it("the network is the servers that were named, also after a redirect", async () => {
    const seen: string[] = [];
    const server = http.createServer((q, r) => {
      seen.push(`${q.method} ${q.url} ${q.headers.authorization ?? ""}`);
      if (q.url === "/away") {
        r.writeHead(302, { location: "http://127.0.0.2:9/x" });
        r.end();
      } else r.end(`got ${q.url}`);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const at = `127.0.0.1:${(server.address() as any).port}`;
    const more = `permissions: { network: ["${at}"] },`;
    expect(
      (
        await attempt(
          `context.fetch('http://${at}/ok').then((r) => r.body)`,
          more,
        )
      ).text,
    ).toBe("got /ok");
    expect(
      (await attempt(`context.fetch('http://${at}/away')`, more)).text,
    ).toContain("not allowed");
    expect(
      (await attempt(`context.fetch('http://localhost:1/')`, more)).text,
    ).toContain("not allowed");
    expect(
      (await attempt(`context.fetch('file:///etc/passwd')`, more)).text,
    ).toContain("cannot be fetched");
    expect(seen).toHaveLength(2);
    server.close();
  });

  it("programs run by name, without a shell or our environment, and end with the tool", async () => {
    process.env.CT_SECRET = "s3cret";
    const more = "permissions: { run: ['node', 'sleep'], env: ['CT_SECRET'] },";
    const r = await use(
      "const r = await context.run('node', ['-e', 'console.log(process.env.CT_SECRET, process.argv[1], process.cwd())', '$(id)']); return [context.env.CT_SECRET, r.exitCode, r.stdout.trim()]",
      more,
    );
    expect(JSON.parse(r.text)).toEqual([
      "s3cret",
      0,
      `undefined $(id) ${REPO}`,
    ]);
    expect((await attempt("context.run('ls', [])", more)).text).toContain(
      'run: ["ls"]',
    );
    expect(
      (await attempt("context.run('/bin/sleep', ['1'])", more)).text,
    ).toContain("not allowed");
    const marker = `31.${process.pid}`;
    await use(
      `return await context.run('sleep', ['${marker}'])`,
      `${more} timeoutMs: 400,`,
    );
    await new Promise((x) => setTimeout(x, 200));
    const left = execFileSync("ps", ["-eo", "args"]).toString();
    expect(left).not.toContain(`sleep ${marker}`);
  });

  it("built-in tools: only the named, read-only ones, and only as far as the user allows them", async () => {
    execFileSync("git", ["init", "-q"], { cwd: REPO });
    const more =
      "permissions: { tools: ['git_status', 'run_terminal_command', 'multi_edit', 'other'] },";
    put(REPO_TOOLS, "other.js", script("other"));
    await approve("other");
    expect(
      (await attempt("context.callTool('git_status', {})", more)).text,
    ).toContain("branch");
    for (const name of ["run_terminal_command", "multi_edit", "other"])
      expect(
        (await attempt(`context.callTool('${name}', {})`, more)).text,
        name,
      ).toContain("cannot be used from a custom tool");
    for (const [policy, text] of [
      ["disabled", "is switched off"],
      ["allowedWithPermission", "needs the user's approval"],
    ])
      expect(
        (
          await use(
            "return await context.callTool('git_status', {})",
            more,
            {},
            { toolPolicies: { git_status: policy } },
          )
        ).error,
      ).toContain(text);
  });
});

describe("the examples and the starter file", () => {
  beforeEach(() => {
    const src: Record<string, string> = {
      "src/a.ts":
        "// TODO: first\nexport function alpha() {}\n// FIXME second\n",
      "src/b.ts": "export function beta() {}\n",
      "test/a.spec.ts": "alpha();\n",
      "README.md": "x\n",
    };
    for (const [f, t] of Object.entries(src)) put(REPO, f, t);
    const git = (...a: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=Ann B", "-c", "user.email=a@x", ...a],
        { cwd: REPO, env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull } },
      );
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "feat: a | b");
    git("commit", "-q", "--allow-empty", "-m", "second");
    ide.getSearchResults = async (q: string) =>
      ["src/a.ts", "src/b.ts", "test/a.spec.ts"]
        .filter((f) => src[f].includes(q))
        .map((f) => `./${f}\n  ${q}`)
        .join("\n");
  });

  it("every example loads and does what it says", async () => {
    for (const f of fs.readdirSync(EXAMPLES))
      fs.copyFileSync(path.join(EXAMPLES, f), path.join(REPO_TOOLS, f));
    await manager.refresh();
    const tools = manager.list().tools;
    expect(tools.map((t) => t.problem)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    for (const t of tools) await approve(t.name);
    const json = async (name: string, args: object) => {
      const r = await call(name, args);
      expect(r.error, name).toBeUndefined();
      return JSON.parse(r.text);
    };
    expect(
      await json("count_project_files", {
        directory: "src",
        extensions: ["ts"],
      }),
    ).toEqual({
      directory: "src",
      count: 2,
      byExtension: { ts: 2 },
    });
    expect(await json("commits_per_author", {})).toEqual({
      commits: 2,
      authors: [{ author: "Ann B", count: 2 }],
    });
    expect(
      await json("commits_per_author", { path: "src/a.ts" }),
    ).toMatchObject({ commits: 1 });
    expect((await json("find_todos", {})).items).toEqual([
      { file: "src/a.ts", line: 1, kind: "TODO", text: "first" },
      { file: "src/a.ts", line: 3, kind: "FIXME", text: "second" },
    ]);
    expect(
      await json("convert_case", {
        names: ["getHTTPUrl", "a_b"],
        style: "kebab",
      }),
    ).toEqual({
      getHTTPUrl: "get-http-url",
      a_b: "a-b",
    });
    expect(
      await json("tested_symbols", { symbols: ["alpha", "beta"] }),
    ).toEqual({
      tested: { alpha: ["test/a.spec.ts"] },
      untested: ["beta"],
    });
  });

  it("a new tool is created, works, and is never overwritten", async () => {
    const file = await manager.create("my_tool", "workspace");
    expect(info("my_tool")).toMatchObject({
      status: "needs-approval",
      permissions: ["read"],
    });
    await approve("my_tool");
    expect(
      JSON.parse((await call("my_tool", { directory: "src" })).text),
    ).toEqual({
      directory: "src",
      total: 2,
      counts: { ".ts": 2 },
    });
    await expect(manager.create("my_tool", "workspace")).rejects.toThrow();
    await expect(manager.create("read_file", "user")).rejects.toThrow(
      "another tool",
    );
    expect(fs.existsSync(file)).toBe(true);
  });
});

/** What the server sees, over HTTP. A stand-in answers; no model is involved. */
describe("the round trip", () => {
  it("schema, call, script, result, next request; and a changed schema in the one after", async () => {
    const bodies: any[] = [];
    const server = http.createServer((q, r) => {
      let raw = "";
      q.on("data", (d) => (raw += d));
      q.on("end", () => {
        bodies.push(JSON.parse(raw));
        const delta =
          bodies.length === 1
            ? {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "c1",
                    type: "function",
                    function: {
                      name: "count_project_files",
                      arguments: '{"directory":"src"}',
                    },
                  },
                ],
              }
            : { role: "assistant", content: "Two." };
        const chunk = (c: object) =>
          `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, ...c }] })}\n\n`;
        r.writeHead(200, { "Content-Type": "text/event-stream" });
        r.end(
          chunk({ delta, finish_reason: null }) +
            chunk({
              delta: {},
              finish_reason: bodies.length === 1 ? "tool_calls" : "stop",
            }) +
            "data: [DONE]\n\n",
        );
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    put(REPO, "src/a.ts", "");
    put(REPO, "src/b.ts", "");
    const example = fs.readFileSync(
      path.join(EXAMPLES, "count_project_files.js"),
      "utf8",
    );
    put(REPO_TOOLS, "count.js", example);
    await approve("count_project_files");

    const llm = new OpenAI({
      model: "qwen",
      apiBase: `http://127.0.0.1:${(server.address() as any).port}/v1/`,
      capabilities: { tools: true },
      contextLength: 32768,
    });
    const request = async (messages: any[]) => {
      const calls: ToolCall[] = [];
      for await (const c of llm.streamChat(
        messages,
        new AbortController().signal,
        {
          tools: [...builtIn, ...manager.toolsFor([])],
        },
      ))
        if (c.role === "assistant" && c.toolCalls)
          calls.push(...(c.toolCalls as ToolCall[]));
      return calls;
    };
    const user = { role: "user", content: "How many files are in src?" };
    const [toolCall] = await request([user]);
    const sent = (n: number) =>
      bodies[n].tools.find(
        (t: any) => t.function.name === "count_project_files",
      ).function;
    expect(sent(0)).toEqual({
      name: "count_project_files",
      description: "Count the files of a project directory, by extension",
      parameters: info("count_project_files").parameters,
    });
    expect(sent(0).parameters.required).toEqual(["directory"]);

    const result = await call(
      toolCall.function.name,
      JSON.parse(toolCall.function.arguments),
    );
    put(
      REPO_TOOLS,
      "count.js",
      example.replace("Count the files", "Tally the files"),
    );
    await approve("count_project_files");
    await request([
      user,
      { role: "assistant", content: "", toolCalls: [toolCall] },
      { role: "tool", toolCallId: toolCall.id, content: result.text },
    ]);
    const answer = bodies[1].messages.find((m: any) => m.role === "tool");
    expect(
      JSON.parse(
        JSON.stringify(answer.content).includes("{") ? result.text : "{}",
      ),
    ).toMatchObject({ count: 2 });
    expect(JSON.stringify(answer)).toContain("count");
    expect(sent(1).description).toContain("Tally the files");
    server.close();
  });
});
