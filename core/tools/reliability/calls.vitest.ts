/** A call that is stopped, takes too long, goes wrong, or runs next to others. */
import { spawn } from "node:child_process";
import dns from "node:dns/promises";
import * as fs from "node:fs";
import * as os from "node:os";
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

vi.hoisted(() => {
  process.env.CONTINUE_GLOBAL_DIR = require("node:fs").mkdtempSync(
    require("node:path").join(
      require("node:os").tmpdir(),
      "continue-calls-home-",
    ),
  );
});

import type { IDE, Tool, ToolExtras } from "../..";
import {
  ContinueError,
  ContinueErrorReason as Reason,
} from "../../util/errors";
import { workspaceChanged } from "../../util/workspaceVersion";
import { runCall } from "../approval/boundary";
import { BuiltInToolNames as T } from "../builtIn";
import {
  callSignal,
  cancelCall,
  endWithCall,
  forAll,
  runBounded,
  throwIfStopped,
} from "../running";
import { shortened, toolError } from "../toolError";
import { cancelWeb, forgetPages } from "../web/pages";
import { allTools, gitIn, worldIde, writeWorld } from "./world";

const root = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "continue-calls-")),
);
const dir = path.join(root, "repo");
const real = worldIde(dir);
let tools: Tool[] = [];
const at = (f: string) => path.join(dir, f);
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function call(
  id: string,
  name: T,
  args: object,
  over: { ide?: IDE; fetch?: any } = {},
) {
  return runCall(
    tools.find((t) => t.function.name === name)!,
    {
      id,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
    {
      ide: over.ide ?? real,
      fetch: over.fetch,
      toolCallId: id,
      llm: { contextLength: 32768 },
      tool: tools.find((t) => t.function.name === name)!,
      config: {
        tools,
        rules: [],
        selectedModelByRole: { chat: { contextLength: 32768 } },
      },
    } as unknown as ToolExtras,
    { auto: true } as any,
  ) as Promise<any>;
}
const textOf = (r: any) => r.contextItems.map((i: any) => i.content).join("\n");
const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

beforeAll(async () => {
  tools = await allTools(real);
  vi.spyOn(dns, "lookup").mockResolvedValue([
    { address: "93.184.216.34", family: 4 },
  ] as any);
  fs.mkdirSync(dir);
  await writeWorld(dir);
});
beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe("Stop", () => {
  it("ends the call at once, and it says so", async () => {
    let over = false;
    const slow = {
      ...real,
      readFile: () => new Promise<string>(() => {}),
    } as IDE;
    const c = call(
      "s1",
      T.ReadFile,
      { filepath: "src/util/money.ts" },
      { ide: slow },
    ).finally(() => (over = true));
    await tick();
    expect(over).toBe(false);
    expect(cancelCall("s1")).toBe(true);
    const r = await c;
    expect(r).toMatchObject({
      contextItems: [],
      errorReason: Reason.Cancelled,
    });
    expect(cancelCall("s1")).toBe(false);
  });

  it("reaches a process that was started somewhere below", async () => {
    let pid = 0;
    const c = runBounded(
      "ls",
      "s2",
      () =>
        new Promise<void>((resolve) => {
          const p = spawn("sleep", ["30"]);
          pid = p.pid!;
          endWithCall(() => p.kill());
          p.on("close", () => resolve());
        }),
    );
    c.catch(() => {});
    await tick();
    expect(gone(pid)).toBe(false);
    cancelCall("s2");
    await expect(c).rejects.toMatchObject({ reason: Reason.Cancelled });
    await vi.waitFor(() => expect(gone(pid)).toBe(true));
  });

  it("starts nothing more for a call that was stopped", async () => {
    let started = 0;
    const c = runBounded("ls", "s3", async () => {
      for (;;) {
        throwIfStopped();
        started++;
        await tick(5);
      }
    });
    c.catch(() => {});
    await tick();
    cancelCall("s3");
    await expect(c).rejects.toBeInstanceOf(ContinueError);
    const then = started;
    await tick(40);
    expect(started).toBeLessThanOrEqual(then + 1);
  });

  it("leaves the other calls of the same answer alone", async () => {
    const slow = {
      ...real,
      readFile: () => new Promise<string>(() => {}),
    } as IDE;
    const stopped = call(
      "s4",
      T.ReadFile,
      { filepath: "src/util/money.ts" },
      { ide: slow },
    );
    const other = call("s5", T.GrepSearch, { query: "OrdersService" });
    await tick(1);
    cancelCall("s4");
    expect((await stopped).errorReason).toBe(Reason.Cancelled);
    expect(textOf(await other)).toContain("orders.service.ts");
  });

  it("work that others wait for as well does not end with the call that began it", async () => {
    let inside: AbortSignal | undefined;
    let shared: Promise<string> | undefined;
    const c = runBounded("ls", "s6", async () => {
      shared = forAll(async () => {
        await tick(30);
        inside = callSignal();
        throwIfStopped();
        return "index";
      });
      await shared;
    });
    c.catch(() => {});
    await tick(5);
    cancelCall("s6");
    await expect(c).rejects.toBeInstanceOf(ContinueError);
    expect(await shared).toBe("index");
    expect(inside).toBeUndefined();
  });

  it("the page one of two calls gave up is still read by the other; both give up: it is not", async () => {
    let signal: AbortSignal | undefined;
    let answer: (r: Response) => void = () => {};
    let n = 0;
    const fetch = (_: any, o: any) => {
      n++;
      signal = o.signal;
      return new Promise((r, no) => {
        answer = r as any;
        o.signal?.addEventListener("abort", () => no(new Error("aborted")));
      });
    };
    const html = () =>
      new Response(
        "<html><body><main><h1>A</h1><p>Text of it.</p></main></body></html>",
        { headers: { "content-type": "text/html" } },
      );
    const url = "https://docs.example.com/shared";
    forgetPages();
    let a = call("w1", T.FetchUrl, { url }, { fetch });
    let b = call("w2", T.FetchUrl, { url }, { fetch });
    await vi.waitFor(() => expect(n).toBe(1));
    cancelWeb("w1");
    expect((await a).errorReason).toBe(Reason.Cancelled);
    expect(signal!.aborted).toBe(false);
    answer(html());
    expect(textOf(await b)).toContain("Text of it.");
    expect(n).toBe(1);

    forgetPages();
    a = call("w3", T.FetchUrl, { url }, { fetch });
    b = call("w4", T.FetchUrl, { url }, { fetch });
    await vi.waitFor(() => expect(n).toBe(2));
    cancelWeb("w3");
    cancelWeb("w4");
    expect((await a).errorReason).toBe(Reason.Cancelled);
    expect((await b).errorReason).toBe(Reason.Cancelled);
    expect(signal!.aborted).toBe(true);
    // and the next one does not get what was given up
    const c = call("w5", T.FetchUrl, { url }, { fetch });
    await vi.waitFor(() => expect(n).toBe(3));
    answer(html());
    expect(textOf(await c)).toContain("Text of it.");
  });
});

describe("time", () => {
  it("a call that hangs ends, with what to do instead", async () => {
    const e: any = await runBounded(
      T.GrepSearch,
      "t1",
      () => new Promise(() => {}),
      30,
    ).catch((x) => x);
    expect(e).toMatchObject({ reason: Reason.TimedOut });
    expect(e.message).toMatch(/grep_search was ended after .* Ask for less/);
  });
  it("one that ends in time leaves no timer and no signal behind", async () => {
    expect(await runBounded("ls", "t2", async () => 1, 30)).toBe(1);
    expect(cancelCall("t2")).toBe(false);
    expect(callSignal()).toBeUndefined();
  });
});

describe("what goes wrong is said in words the model can use", () => {
  const of = (code: string, message: string, more = {}) =>
    Object.assign(new Error(message), { code, ...more });
  const say = (e: unknown) => toolError(e, { function: { name: "ls" } });
  it("codes of the file system", () => {
    expect(
      say(
        of("ENOENT", "ENOENT: no such file or directory, open '/w/a.ts'", {
          path: "/w/a.ts",
        }),
      ),
    ).toEqual({
      errorMessage: "There is no file or folder /w/a.ts (any more).",
      errorReason: Reason.FileNotFound,
    });
    expect(
      say(of("ENOTDIR", "ENOTDIR: not a directory, scandir")).errorReason,
    ).toBe(Reason.DirectoryNotFound);
    // what a tool has put into words itself stays
    expect(say(of("ENOENT", "Use another folder.")).errorMessage).toBe(
      "Use another folder.",
    );
  });
  it("a mistake of ours is told as one, not as one of the model", () => {
    const e = (() => {
      try {
        (undefined as any).x;
      } catch (x) {
        return x;
      }
    })();
    expect(say(e)).toMatchObject({ errorReason: Reason.Unknown });
    expect(say(e).errorMessage).toMatch(/failed inside of the extension/);
    expect(
      say(
        new SyntaxError("Invalid regular expression: /(/: Unterminated group"),
      ).errorMessage,
    ).toMatch(/^Invalid regular expression/);
  });
  it("no stack, and not 200,000 characters of an argument", () => {
    const s = shortened(
      `It failed: ${"x".repeat(200_000)}\n    at run (/a/b.ts:1:2)\nthe end`,
    );
    expect(s.length).toBeLessThan(2100);
    expect(s).toMatch(/characters left out/);
    expect(s).not.toContain("b.ts:1");
    expect(s.endsWith("the end")).toBe(true);
    const plain = new ContinueError(Reason.FileTooLarge, "Too large.");
    expect(say(plain)).toEqual({
      errorMessage: "Too large.",
      errorReason: Reason.FileTooLarge,
    });
  });
});

describe("things that happen while a call runs", () => {
  it("the file is deleted between finding and reading it", async () => {
    fs.writeFileSync(at("src/soon-gone.ts"), "export const a = 1;\n");
    const ide = {
      ...real,
      readFile: async (u: string) => {
        fs.rmSync(at("src/soon-gone.ts"), { force: true });
        return real.readFile(u);
      },
    } as IDE;
    const r = await call(
      "f1",
      T.ReadFile,
      { filepath: "src/soon-gone.ts" },
      { ide },
    );
    expect(r.contextItems).toEqual([]);
    expect(r.errorMessage).toMatch(/no file|not exist|not found/i);
    expect(r.errorMessage).not.toMatch(/ENOENT/);
  });

  it("the file changes: the next read and outline show the new text, not the old", async () => {
    const f = at("src/changing.ts");
    fs.writeFileSync(f, "export function before() {}\n");
    expect(
      textOf(await call("f2", T.FileOutline, { filepath: "src/changing.ts" })),
    ).toContain("before");
    fs.writeFileSync(f, "export function after() {}\n");
    const r = textOf(
      await call("f3", T.FileOutline, { filepath: "src/changing.ts" }),
    );
    expect(r).toContain("after");
    expect(r).not.toContain("before");
    expect(
      textOf(
        await call("f4", T.ReadSymbol, {
          filepath: "src/changing.ts",
          symbol: "after",
        }),
      ),
    ).toContain("after");
    fs.rmSync(f);
  });

  it("another branch: the state, the log and the graph are those of the branch", async () => {
    expect(textOf(await call("g1", T.GitStatus, {}))).toContain("main");
    gitIn(dir, "stash", "-q");
    gitIn(dir, "switch", "-q", "-c", "other");
    fs.writeFileSync(
      at("src/util/tax.ts"),
      'import { round } from "./money";\nexport const tax = (n: number) => round(n * 0.2);\n',
    );
    gitIn(dir, "add", "-A");
    gitIn(dir, "commit", "-q", "-m", "feat: tax");
    workspaceChanged(); // what the editor's watcher reports, or the end of a command

    expect(textOf(await call("g2", T.GitStatus, {}))).toContain("other");
    expect(textOf(await call("g3", T.GitLog, {}))).toContain("feat: tax");
    expect(
      textOf(
        await call("g4", T.DependencyGraph, { target: "src/util/money.ts" }),
      ),
    ).toContain("tax.ts");
    gitIn(dir, "switch", "-q", "main");
    workspaceChanged();
    expect(textOf(await call("g5", T.GitLog, {}))).not.toContain("feat: tax");
    expect(
      textOf(
        await call("g6", T.DependencyGraph, { target: "src/util/money.ts" }),
      ),
    ).not.toContain("tax.ts");
    gitIn(dir, "stash", "pop", "-q");
  });

  it("no folder is open: said, for every tool that needs one", async () => {
    const ide = { ...real, getWorkspaceDirs: async () => [] } as IDE;
    for (const [name, args] of [
      [T.ReadFile, { filepath: "a.ts" }],
      [T.ProjectMap, {}],
      [T.GitStatus, {}],
      [T.FindTests, { files: ["a.ts"] }],
      [T.ProjectInspect, { what: "routes" }],
      [T.UpdateProjectMemory, { section: "conventions", text: "A fact." }],
    ] as [T, object][]) {
      const r = await call(`n-${name}`, name, args, { ide });
      expect(r.errorMessage ?? textOf(r), name).toMatch(
        /no (?:workspace|folder|Git)|not (?:exist|found|in a)|no file|open/i,
      );
      expect(r.errorMessage ?? "", name).not.toMatch(
        /undefined|TypeError|inside of the extension/,
      );
    }
  });

  it.each([
    [
      "the network is down",
      async () => {
        throw Object.assign(new TypeError("fetch failed"), {
          cause: { code: "ENOTFOUND" },
        });
      },
      /could not be reached/,
    ],
    [
      "the server is broken",
      async () => new Response("oops", { status: 503 }),
      /HTTP 503/,
    ],
    [
      "the page is no text",
      async () =>
        new Response("x", { headers: { "content-type": "video/mp4" } }),
      /cannot be read as text/,
    ],
    [
      "the page is empty",
      async () =>
        new Response("<html></html>", {
          headers: { "content-type": "text/html" },
        }),
      /no text/,
    ],
    [
      "it leads round in circles",
      async (u: any) =>
        new Response(null, { status: 302, headers: { location: String(u) } }),
      /without an end/,
    ],
  ])("the web: %s", async (_, fetch, said) => {
    forgetPages();
    const r = await call(
      `h-${said}`,
      T.FetchUrl,
      { url: "https://docs.example.com/x" },
      { fetch },
    );
    expect(r.contextItems).toEqual([]);
    expect(r.errorMessage).toMatch(said);
  });

  it("a search that failed is not told as one that found nothing", async () => {
    const down = await call(
      "q1",
      T.WebSearch,
      { query: "typeorm relations a" },
      {
        fetch: async () => {
          throw new TypeError("fetch failed");
        },
      },
    );
    expect(down.errorMessage).toBeTruthy();
    expect(down.contextItems).toEqual([]);
    const broken = {
      ...real,
      getSearchResults: async () => {
        throw new Error("rg: could not start");
      },
    } as IDE;
    expect(
      (await call("q2", T.GrepSearch, { query: "round" }, { ide: broken }))
        .errorMessage,
    ).toMatch(/could not start/);
    const none = await call("q3", T.GrepSearch, {
      query: "nothing_is_called_that",
    });
    expect(none.errorMessage).toBeUndefined();
    expect(textOf(none)).toMatch(/no results/i);
  });
});

it("the codebase search has an answer before there is an index of meanings", async () => {
  const r = textOf(
    await call("cb", T.CodebaseTool, { query: "total of the orders" }),
  );
  expect(r).toMatch(/nothing for this/);
  expect(r).toContain("src/orders/orders.service.ts");
});

describe("many at once", () => {
  it("each result belongs to its call", async () => {
    const files = [
      "src/util/money.ts",
      "src/orders/orders.service.ts",
      "src/orders/order.entity.ts",
      "README.md",
      "test/orders.service.spec.ts",
    ];
    const all = Array.from({ length: 60 }, (_, i) => files[i % files.length]);
    // some answer later than those that were asked after them
    const ide = {
      ...real,
      readFile: async (u: string) => {
        await tick(Math.random() * 15);
        return real.readFile(u);
      },
    } as IDE;
    const results = await Promise.all(
      all.map((filepath, i) =>
        call(`m${i}`, T.ReadFile, { filepath }, { ide }),
      ),
    );
    for (const [i, r] of results.entries()) {
      expect(r.errorMessage).toBeUndefined();
      expect(textOf(r)).toContain(
        fs.readFileSync(at(all[i]), "utf8").split("\n")[0],
      );
    }
  });

  it("the same question from several calls reads the project once", async () => {
    const map = await call("p0", T.ProjectMap, {});
    let reads = 0;
    const ide = {
      ...real,
      readFile: async (u: string) => {
        reads++;
        return real.readFile(u);
      },
    } as IDE;
    fs.appendFileSync(at("src/util/money.ts"), "// touched\n");
    const same = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        call(
          `p${i + 1}`,
          T.DependencyGraph,
          { target: "src/util/money.ts" },
          { ide },
        ),
      ),
    );
    expect(new Set(same.map(textOf)).size).toBe(1);
    // the one that has changed, and not everything, and not once for each of them
    expect(reads).toBeLessThanOrEqual(8);
    expect(textOf(map)).toContain("orders");
  });

  it("one that fails takes none of the others with it", async () => {
    const [a, b, c] = await Promise.all([
      call("x1", T.ReadFile, { filepath: "src/util/money.ts" }),
      call("x2", T.ReadFile, { filepath: "src/no-such-file.ts" }),
      call("x3", T.GitLog, {}),
    ]);
    expect(textOf(a)).toContain("round");
    expect(b.errorMessage).toBeTruthy();
    expect(textOf(c)).toContain("feat: a shop");
  });
});
