import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { Tool } from "../..";
import { clearRepoCache } from "../../git/gitCore";
import { getBaseToolDefinitions, getConfigDependentToolDefinitions } from "..";
import { callTool } from "../callTool";
import { diskIde } from "../custom/testing";
import { isPrivateIp } from "../web/webSafety";

/** Tools that had no test of what they do: each through callTool, on real files. */

const retrieval = vi.hoisted(() => ({ run: async (): Promise<any[]> => [] }));
vi.mock("../../context/retrieval/retrieval", () => ({
  retrieveContextItemsFromEmbeddings: () => retrieval.run(),
}));

const root = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "other-tools-")),
);
const repo = path.join(root, "repo");
const uri = (f: string) => pathToFileURL(path.join(repo, f)).href;
const put = (f: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
  fs.writeFileSync(path.join(repo, f), text);
};
const git = (...a: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], {
    cwd: repo,
  }).toString();

let tools: Tool[];
beforeAll(async () => {
  put("src/a.ts", "export function one() {\n  return 1;\n}\n");
  put(
    "src/b.ts",
    'import { one } from "./a";\nexport const two = one() + 1;\n',
  );
  put("package.json", '{"name":"x"}');
  put(
    ".continue/skills/release/SKILL.md",
    "---\nname: release\ndescription: How to release\n---\nTag it.\n",
  );
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "first");
  tools = [
    ...getBaseToolDefinitions(),
    ...(await getConfigDependentToolDefinitions({
      rules: [],
      enableExperimentalTools: true,
      isRemote: false,
      ide: diskIde(repo),
    } as any)),
  ];
});
beforeEach(clearRepoCache);
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

async function call(
  name: string,
  args: object = {},
  ide: object = {},
  extras: object = {},
) {
  const tool = tools.find((t) => t.function.name === name)!;
  const r = await callTool(
    tool,
    {
      id: "c",
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
    {
      ide: { ...diskIde(repo), ...ide },
      tool,
      toolCallId: "c",
      config: {
        tools,
        rules: [
          { name: "Style", rule: "Two spaces.", sourceFile: uri("r.md") },
        ],
        selectedModelByRole: { chat: { contextLength: 32768 } },
      },
      ...extras,
    } as any,
  );
  return {
    error: r.errorMessage,
    reason: r.errorReason,
    text: r.contextItems.map((i) => i.content).join("\n"),
  };
}

it("view_diff is the diff of now, and a failure is not an empty diff", async () => {
  expect((await call("view_diff")).text).toContain("no differences");
  put("src/a.ts", "export function one() {\n  return 11;\n}\n");
  expect((await call("view_diff")).text).toContain("+  return 11;");
  put("src/a.ts", "export function one() {\n  return 111;\n}\n");
  expect((await call("view_diff")).text).toContain("+  return 111;");
  git("checkout", "-q", "src/a.ts");
  const nowhere = fs.mkdtempSync(path.join(root, "none-"));
  const r = await call("view_diff", {}, diskIde(nowhere));
  expect(r.text).toBe("");
  expect(r.error).toMatch(/repository/i);
});

it("codebase: a search that failed is an error; what does not fit is counted", async () => {
  retrieval.run = async () => {
    throw new Error("no index");
  };
  expect(await call("codebase", { query: "x" })).toMatchObject({
    error: "no index",
    text: "",
  });
  retrieval.run = async () =>
    Array.from({ length: 30 }, (_, i) => ({
      name: `${i}`,
      description: "",
      content: "x".repeat(4000),
    }));
  expect((await call("codebase", { query: "x" })).text).toMatch(
    /\d+ more results are not shown/,
  );
});

const place = (f: string, line: number) => ({
  filepath: uri(f),
  line,
  character: 0,
  endLine: line,
  endCharacter: 1,
});
it("language tools: what the provider says, and no provider is not 'nothing found'", async () => {
  const asked: any[] = [];
  const answer = (a: any) => ({
    languageQuery: async (q: any) => (asked.push(q), a),
  });
  const at = { filepath: "src/a.ts", line: 1, column: 17 };
  for (const [name, kind] of [
    ["find_definition", "definition"],
    ["find_references", "references"],
    ["get_type_definition", "typeDefinition"],
    ["get_implementations", "implementations"],
  ]) {
    asked.length = 0;
    const found = await call(
      name,
      at,
      answer({
        supported: true,
        locations: [place("src/b.ts", 1), place("src/a.ts", 0)],
      }),
    );
    expect(asked[0], name).toMatchObject({
      kind,
      filepath: uri("src/a.ts"),
      line: 0,
      character: 16,
    });
    expect(found.text, name).toMatch(
      /2 result[\s\S]*src\/a\.ts:1[\s\S]*src\/b\.ts:2/,
    );
    expect(
      (await call(name, at, answer({ supported: true, locations: [] }))).text,
      name,
    ).toMatch(/^No /m);
    const none = await call(name, at, answer({ supported: false }));
    expect(none, name).toMatchObject({ text: "", reason: "not_supported" });
    expect(none.error, name).toContain("grep_search");
  }
  expect(
    (
      await call(
        "get_hover_info",
        at,
        answer({ supported: true, hover: "function one(): number" }),
      )
    ).text,
  ).toContain("function one(): number");
  const calls = ["x", "y", "z"].map((name, i) => ({
    name,
    kind: "function",
    location: place("src/b.ts", i),
    callSites: [],
  }));
  const page = await call(
    "get_call_hierarchy",
    { ...at, direction: "incoming", limit: 1, offset: 1 },
    answer({ supported: true, calls }),
  );
  expect(page.text).toContain("← y");
  expect(page.text).not.toMatch(/← [xz]/);
  expect(page.text).toContain("pass offset=2");
});

it("project memory: kept, found, corrected, removed; never a secret", async () => {
  const add = (text: string) =>
    call("update_project_memory", {
      section: "conventions",
      op: "add",
      text,
      status: "verified",
    });
  expect((await add("Tests end with .spec.ts")).error).toBeUndefined();
  expect((await call("get_project_memory")).text).toContain(
    "Tests end with .spec.ts",
  );
  expect((await add("password = hunter2hunter2")).error).toMatch(/secret/);
  expect((await call("get_project_memory")).text).not.toContain("hunter2");
  await call("update_project_memory", {
    section: "conventions",
    op: "remove",
    match: "spec",
  });
  expect((await call("get_project_memory")).text).not.toContain("spec.ts");
});

it("skills and rules: by their name, and the names there are when it is wrong", async () => {
  expect((await call("read_skill", { skillName: "release" })).text).toContain(
    "Tag it.",
  );
  const wrong = await call("read_skill", { skillName: "nope" });
  expect(wrong).toMatchObject({ reason: "skill_not_found", text: "" });
  expect(wrong.error).toContain("release");
  expect((await call("request_rule", { name: "Style" })).text).toBe(
    "Two spaces.",
  );
  expect((await call("request_rule", { name: "No" })).reason).toBe(
    "rule_not_found",
  );
});

it("dependency_graph and view_repo_map name the files there are", async () => {
  const graph = await call("dependency_graph", { filepath: "src/a.ts" });
  expect(graph.error).toBeUndefined();
  expect(graph.text).toContain("src/b.ts");
  const map = await call(
    "view_repo_map",
    {},
    {},
    {
      llm: {
        model: "x",
        contextLength: 32768,
        countTokens: (t: string) => t.length / 4,
      },
    },
  );
  expect(map.error).toBeUndefined();
  expect(map.text).toContain("src/a.ts");
});

/** An answer whose body comes in pieces. */
const page = (
  chunks: () => AsyncGenerator<Uint8Array>,
  o: { status?: number; type?: string } = {},
) => ({
  ok: (o.status ?? 200) < 300,
  status: o.status ?? 200,
  statusText: "",
  headers: new Headers({ "content-type": o.type ?? "text/plain" }),
  body: chunks(),
});
const bytes = (s: string) => new TextEncoder().encode(s);

it("fetch_url: an endless page ends, a slow one times out, and no private address", async () => {
  let n = 0;
  // another address each time: a page that was read is not loaded again
  const get = (p: any, url = `http://93.184.216.34/${++n}`) =>
    call("fetch_url", { url }, {}, { fetch: async () => p });
  const cafe = bytes("Café");
  const split = await get(
    page(async function* () {
      yield cafe.slice(0, 4);
      yield cafe.slice(4);
    }),
  );
  expect(split.text).toContain("Café");
  const endless = await get(
    page(async function* () {
      for (;;) yield bytes("word ".repeat(20000));
    }),
  );
  expect(endless.text).toContain("truncated at char");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const slow = get(
    page(async function* () {
      yield bytes("a");
      await new Promise(() => {});
    }),
  );
  await vi.waitFor(async () => {
    await vi.advanceTimersByTimeAsync(16_000);
    expect(vi.getTimerCount()).toBe(0);
  });
  vi.useRealTimers();
  expect((await slow).error).toMatch(/Timed out after 15s/);
  for (const url of [
    "http://127.0.0.1/",
    "http://[::ffff:127.0.0.1]/",
    "http://[64:ff9b::a00:1]/",
    "http://2130706433/",
    "http://0x7f.1/",
    "http://localhost:11434/",
    "file:///etc/passwd",
  ])
    expect((await get(undefined, url)).error, url).toMatch(/not allowed|Only/);
  expect(isPrivateIp("::ffff:5db8:d822")).toBe(false);
});

it("web_search: being turned away is not 'no results'", async () => {
  const search = (p: any) =>
    call(
      "web_search",
      { query: "typeorm order" },
      {},
      { fetch: async () => p },
    );
  const html = (s: string, status = 200) =>
    page(
      async function* () {
        yield bytes(s);
      },
      { status, type: "text/html" },
    );
  expect((await search(html("<form>", 202))).error).toContain("did not answer");
  expect((await search(html("<p>nothing</p>"))).text).toContain("No results");
  const hit = `<div class="result"><a class="result__a" href="https://typeorm.io/a">Docs</a><span class="result__snippet">s</span></div>`;
  expect((await search(html(hit))).text).toContain("https://typeorm.io/a");
});
