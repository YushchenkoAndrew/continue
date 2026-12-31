/**
 * What every built-in tool has to keep to, asked of every tool in the registry: whoever adds one gets
 * these checks by adding it, and the first of them fails until world.ts says how it is called.
 *
 * The calls go through the two steps that the chat uses (checkCall, runCall), in a project on disk
 * with a real Git, a real ripgrep and a real SQLite. The web is a stub; nothing leaves the computer.
 */
import { createHash } from "node:crypto";
import dns from "node:dns/promises";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.CONTINUE_GLOBAL_DIR = require("node:fs").mkdtempSync(
    require("node:path").join(
      require("node:os").tmpdir(),
      "continue-contract-home-",
    ),
  );
});
// the tokenizer runs in a worker that only the built extension has
vi.mock("../../llm/countTokens", async (real) => ({
  ...(await real<object>()),
  countTokensAsync: async (t: string) => Math.ceil(String(t).length / 4),
}));

import type { Tool, ToolExtras } from "../..";
import { operationsOf, permissionOf } from "../../capabilities/catalog";
import { CapabilityManager } from "../../capabilities/manager";
import { DatabaseManager } from "../../database/manager";
import { runCall, checkCall } from "../approval/boundary";
import { BuiltInToolNames as T, CLIENT_TOOLS_IMPLS } from "../builtIn";
import { buildSandboxForTests } from "../custom/testing";
import { ON_DEMAND } from "../../util/toolBudget";
import { hasOwnLimit } from "../running";
import {
  allTools,
  EXAMPLES,
  SECRET,
  STYLE,
  worldIde,
  writeWorld,
} from "./world";

const root = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "continue-contract-")),
);
const dir = path.join(root, "repo");
const ide = worldIde(dir);
let tools: Tool[] = [];
// the name that web_search had: still understood in older sessions, not offered any more
const names: string[] = Object.values(T).filter((t) => t !== T.SearchWeb);
const toolOf = (name: string) => tools.find((t) => t.function.name === name)!;
const inChat = (name: string) =>
  (CLIENT_TOOLS_IMPLS as string[]).includes(name);

const page = async (u: unknown) =>
  new Response(
    String(u).includes("duckduckgo")
      ? `<div class="result"><a class="result__a" href="https://docs.example.com/page">Docs</a><a class="result__snippet">relations</a></div>`
      : "<html><body><main><h1>Page</h1><p>Relations work like this.</p></main></body></html>",
    { status: 200, headers: { "content-type": "text/html" } },
  );

interface Outcome {
  refused?: string;
  error?: string;
  text: string;
  items: any[];
  ms: number;
}
let n = 0;
async function call(
  name: string,
  args: Record<string, unknown>,
): Promise<Outcome> {
  const tool = toolOf(name);
  const id = `contract-${++n}`;
  const from = performance.now();
  const done = (o: Partial<Outcome>): Outcome => ({
    text: "",
    items: [],
    ...o,
    ms: performance.now() - from,
  });
  let plan: any;
  try {
    plan = ((await checkCall(tool, args, ide, id)) as any)?.plan;
  } catch (e: any) {
    return done({ refused: e.message });
  }
  // the chat runs these itself, with the proposal and the review of the change (see gui: editTools.test.ts)
  if (inChat(name)) return done({ text: "checked" });
  const r: any = await runCall(
    tool,
    {
      id,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
    {
      ide,
      tool,
      toolCallId: id,
      fetch: page,
      llm: {
        countTokens: (t: string) => Math.ceil(t.length / 4),
        contextLength: 32768,
      },
      config: {
        tools,
        rules: [STYLE],
        selectedModelByRole: { chat: { contextLength: 32768 } },
      },
    } as unknown as ToolExtras,
    plan
      ? ({ planId: plan.id, fingerprint: plan.fingerprint } as any)
      : ({ auto: true } as any),
  );
  return done({
    error: r.errorMessage,
    items: r.contextItems ?? [],
    text: (r.contextItems ?? []).map((i: any) => i.content).join("\n"),
  });
}

/** Every file of the project, so that a tool that only reads is held to it. */
function fingerprint(): string {
  const h = createHash("sha1");
  const walk = (d: string) => {
    for (const e of fs
      .readdirSync(d, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.name === ".git") continue;
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else h.update(f).update(fs.readFileSync(f));
    }
  };
  walk(dir);
  return h.digest("hex");
}

beforeAll(async () => {
  tools = await allTools(ide);
  vi.spyOn(dns, "lookup").mockResolvedValue([
    { address: "93.184.216.34", family: 4 },
  ] as any);
  vi.spyOn(console, "error").mockImplementation(() => {});
  fs.mkdirSync(dir);
  await writeWorld(dir);
  buildSandboxForTests(path.resolve(__dirname, "../.."), path.join(root, "sb"));
  CapabilityManager.getInstance().setTools(tools);
  const m = DatabaseManager.getInstance();
  const p = await m.save(ide, {
    name: "shop",
    kind: "sqlite",
    file: path.join(dir, "data/shop.db"),
    access: "write",
  } as any);
  await m.connect(ide, p.id);
  // as the user approves it: until then it does not run
  const before = await call(T.RunWorkflow, { name: "look" });
  expect(before.refused).toContain("needs-approval");
  const approved = await call(T.ChangeCapability, {
    action: "install",
    kind: "workflow",
    name: "look",
  });
  expect(approved.refused ?? approved.error).toBeUndefined();
}, 60_000);
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

/** What only somebody who knows our code can read: a mistake of ours, not of the model. */
const OUR_WORDS =
  /TypeError|RangeError|is not a function|is not iterable|Cannot (?:read|destructure)|\bundefined\b|\[object Object\]|\bE(?:NOENT|ISDIR|NOTDIR|NAMETOOLONG|ACCES)\b|SQLITE_|\bat .*\.[tj]s:\d|Maximum call|failed inside of the extension/;
const TYPES = ["string", "number", "integer", "boolean", "array", "object"];

it("the registry, the names and the examples are the same set", () => {
  const registered = tools.map((t) => t.function.name);
  expect(registered.sort()).toEqual([...names].sort());
  expect(names.filter((t) => !EXAMPLES[t as T]?.length)).toEqual([]);
  // no tool can go on for ever: it has a limit of its own or the common one (see running.ts)
  for (const t of names) expect(typeof hasOwnLimit(t)).toBe("boolean");
});

describe.each(names)("%s", (name) => {
  let tool: Tool;
  let parameters: any;
  let props: Record<string, any>;
  beforeAll(() => {
    tool = toolOf(name);
    parameters = tool.function.parameters ?? { properties: {} };
    props = parameters.properties ?? {};
  });
  const examples = EXAMPLES[name as T] ?? [];

  it("has a schema that a server and a model can use", () => {
    expect(name).toMatch(/^[a-z][a-z0-9_]{1,63}$/);
    expect(tool.function.description!.length).toBeGreaterThan(20);
    expect(parameters.type ?? "object").toBe("object");
    expect(JSON.parse(JSON.stringify(parameters))).toEqual(parameters);
    for (const r of parameters.required ?? []) expect(props).toHaveProperty(r);
    for (const [k, s] of Object.entries(props)) {
      expect(TYPES, `${k}: ${JSON.stringify(s.type)}`).toContain(
        [].concat(s.type)[0],
      );
      if (s.enum) expect(new Set(s.enum).size).toBe(s.enum.length);
      if (s.type === "array") expect(s.items, k).toBeTruthy();
    }
  });

  it("can be found, and says what it may do", () => {
    expect(permissionOf(name)).toBeTruthy();
    // what is not in every request has to be in the list that find_capabilities searches
    if (ON_DEMAND.has(name))
      expect(operationsOf(name).length).toBeGreaterThan(0);
  });

  it("does what its examples ask, in a form the chat can show", async () => {
    for (const args of examples) {
      const before = tool.readonly ? fingerprint() : "";
      const r = await call(name, args);
      const at = `${name} ${JSON.stringify(args)}`;
      expect(r.refused, at).toBeUndefined();
      expect(r.error, at).toBeUndefined();
      expect(r.text.trim(), at).not.toBe("");
      expect(r.text, at).not.toContain(SECRET);
      expect(r.text, at).not.toContain("[object Object]");
      // a call of a small project is a small result
      expect(r.text.length, at).toBeLessThan(20_000);
      for (const i of r.items)
        expect([typeof i.name, typeof i.description, typeof i.content]).toEqual(
          ["string", "string", "string"],
        );
      if (tool.readonly) expect(fingerprint(), at).toBe(before);
    }
  }, 60_000);

  it("names what is missing, before anything runs", async () => {
    for (const r of parameters.required ?? []) {
      const { [r]: _, ...rest } = examples[0];
      const before = fingerprint();
      const out = await call(name, rest);
      expect(out.refused ?? out.error, `without ${r}`).toContain(r);
      expect(out.refused ?? out.error).not.toMatch(OUR_WORDS);
      expect(fingerprint()).toBe(before);
    }
  }, 60_000);

  it("does not take an argument it does not know for one it does", async () => {
    // tools that start or change something refuse it; the others say that it was left out
    const out = await call(name, { ...examples[0], zzz_unknown: 1 });
    expect(out.refused ?? out.error ?? out.text).toBeTruthy();
    if (!tool.readonly && tool.defaultToolPolicy !== "allowedWithoutPermission")
      expect(out.refused ?? out.error).toContain("zzz_unknown");
  }, 60_000);
});

/* ---- values that no model should send, and that one sends sooner or later ---- */

const LONG = "x".repeat(200_000);
const BAD: Record<string, unknown[]> = {
  string: [
    "",
    " ",
    "\0",
    "../../../etc/passwd",
    LONG,
    "🎉'\";--",
    { a: 1 },
    [],
    5,
  ],
  number: [-1, 0, 1e15, 1.5, "abc", null, {}],
  array: [[], "x", [null], [{}], [[]], {}, Array(3000).fill("x")],
  object: [{}, [], "x", { a: { b: [] } }, null],
  boolean: ["yes", 5, null],
};
BAD.integer = BAD.number;
/** They start what they are given; what they do with it has its own suites. */
const STARTS = new Set<string>([
  T.RunTerminalCommand,
  T.RunTests,
  T.RunChecks,
  T.RunReadScript,
]);

describe("wrong values", () => {
  it.each(names.filter((x) => !STARTS.has(x)))(
    "%s: each argument, each wrong value",
    async (name) => {
      const props: Record<string, any> =
        toolOf(name).function.parameters?.properties ?? {};
      const [example] = EXAMPLES[name as T];
      for (const [k, s] of Object.entries(props))
        for (const bad of BAD[[].concat(s.type)[0]] ?? BAD.string) {
          const r = await call(name, { ...example, [k]: bad });
          const at = `${name}.${k}=${JSON.stringify(bad).slice(0, 40)}`;
          const said = r.refused ?? r.error;
          if (said !== undefined) {
            expect(said.trim(), at).not.toBe("");
            expect(said, at).not.toMatch(OUR_WORDS);
            expect(said.length, at).toBeLessThan(2_200);
          }
          expect(said ?? r.text, at).not.toContain(SECRET);
          expect(r.text.length, at).toBeLessThan(120_000);
          expect(r.ms, at).toBeLessThan(6_000);
        }
    },
    120_000,
  );
});
