import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "first-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import { Call, createReplay } from "../../util/test/replayHarness";
import { taskReport } from "../../util/taskExecution";
import { cancelStream } from "./cancelStream";

/**
 * The extension reads what a task obviously begins with before the model has its first step.
 * Request, provider, HTTP, tools and evidence are real; the model's answers are written here.
 */

const { repo, git, world, start, reset } = createReplay(tmp);
const SPEC = "src/v1/shops/__tests__/shops.e2e-spec.ts";
const SEED = "src/v1/shops/__tests__/shops.seed.ts";
const ASK =
  "Look at the last commit, then create an e2e test: GET /v1/shops/:id returns the opening hours.";
const read = (filepath: string): Call => ["read_file", { filepath }];
const support = (on: boolean, thinkingBudget = true) => ({
  severalCalls: { on, from: "template" as const },
  thinkingBudget,
});

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "replay");
  reset();
  world.contextLength = 65_536;
  world.start = true;
  world.testResult = "Tests: 1 passed, 1 total";
  fs.mkdirSync(path.join(repo, path.dirname(SPEC)), { recursive: true });
  fs.writeFileSync(
    path.join(repo, SPEC),
    "import { seedShop } from './shops.seed';\ndescribe('SHOPS_SPEC', () => {});\n",
  );
  fs.writeFileSync(
    path.join(repo, SEED),
    "export const seedShop = () => 'SHOP_SEED';\n",
  );
  git("add", "-A");
  git("commit", "-q", "-m", "fix: opening hours");
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("before the first step", () => {
  it("the commit, the test file and its seed are in the first request, as calls with results", async () => {
    const one = start("first");
    const asked = await one.say(ASK, ["Read."]);
    expect(asked).toBeGreaterThanOrEqual(1);
    const { messages } = one.bodies[0];
    const i = messages.findIndex((m) => m.tool_calls?.length);
    expect(messages[i - 1].role).toBe("user");
    expect(messages[i].tool_calls!.map((c) => c.function.name)).toEqual([
      "git_show",
      "read_file",
      "read_file",
    ]);
    const results = messages.slice(i + 1).filter((m) => m.role === "tool");
    expect(results.map((m) => m.tool_call_id)).toEqual(
      messages[i].tool_calls!.map((c) => c.id),
    );
    expect(results[0].content).toContain("fix: opening hours");
    expect(results[1].content).toContain("SHOPS_SPEC");
    expect(results[2].content).toContain("SHOP_SEED");
    // evidence like any other, and in the report
    expect(one.ledger().ops.map((o) => o.ref)).toEqual(["E1", "E2", "E3"]);
    expect(taskReport("first")).toMatch(
      /Read before the first step: .*E1.* \(\d+ files considered, \d+ ms\); asked for again by the model: 0/,
    );
  });

  it("what is there already is not read a second time, and the report says it was asked for", async () => {
    const one = start("again");
    await one.say(ASK, [[read(SPEC)], "Read."]);
    expect(world.executed.filter(([, a]) => a.filepath === SPEC)).toHaveLength(
      1,
    );
    expect(taskReport("again")).toContain("asked for again by the model: 1");
  });

  it("only once: the next message of the user begins with the model", async () => {
    const one = start("once");
    await one.say(ASK, ["Read."]);
    const ran = world.executed.length;
    await one.say("Go on with the test", ["Yes."]);
    expect(world.executed.length).toBe(ran);
  });

  it("nothing for a question, in an unclear case, or when it is switched off", async () => {
    for (const [name, ask, budget] of [
      ["question", "How do the tests of the shops work?", undefined],
      ["unclear", "Create a test for the login", undefined],
      ["off", ASK, { off: ["start"] }],
    ] as const) {
      world.budget = budget as any;
      world.executed.length = 0;
      await start(name).say(ask, ["Hm."]);
      expect(world.executed, name).toEqual([]);
    }
  });

  it("nothing the user wants to be asked for", async () => {
    world.policies = { git_show: "allowedWithPermission" };
    const one = start("ask");
    await one.say(ASK, ["Read."]);
    expect(world.executed.map(([n]) => n)).toEqual(["read_file", "read_file"]);
  });

  it("nothing at all without the tool to read files", async () => {
    world.policies = { read_file: "disabled" };
    await start("none").say(ASK, ["Hm."]);
    expect(world.executed).toEqual([]);
  });

  it("stopped while it reads: no request is sent", async () => {
    const one = start("stop");
    world.delay = async (name) => {
      if (name !== "read_file") return;
      await one.store.dispatch(cancelStream() as any);
      await new Promise((r) => setTimeout(r, 60));
    };
    await one.say(ASK, ["Never sent."]);
    expect(one.bodies).toEqual([]);
    expect(one.session().isStreaming).toBe(false);
    for (const c of one
      .session()
      .history.flatMap((h) => h.toolCallStates ?? []))
      expect(["done", "canceled"]).toContain(c.status);
  });
});

describe("what the server can do", () => {
  it.each([true, false])(
    "several calls are asked for only if the template has them: %s",
    async (on) => {
      world.support = support(on);
      const one = start(`calls-${on}`);
      await one.say("What is in src?", [[read(SPEC), read(SEED)], "Files."]);
      for (const b of one.bodies) expect(b.parallel_tool_calls).toBe(on);
    },
  );
  it("no answer: as before", async () => {
    const one = start("quiet");
    await one.say("What is in src?", ["Files."]);
    expect(one.bodies[0].parallel_tool_calls).toBe(false);
  });
  it("the report says how many calls came in one answer", async () => {
    world.start = false;
    world.support = support(true);
    const one = start("report");
    await one.say(ASK, [[read(SPEC), read(SEED)], [["git_log", {}]], "Read."]);
    const report = taskReport("report")!;
    expect(report).toContain(
      "Several tool calls per answer: asked for (as the model's template on the server says)",
    );
    expect(report).toMatch(
      /Calls per answer: 1\.5 on average, 2 at most; 1 of 2 answers with calls had several/,
    );
  });
});

describe("thinking while files are collected", () => {
  const LOOK = "Fix src/requests/requests.service.ts: details returns a string";
  const limits = (one: ReturnType<typeof start>) =>
    one.bodies.map((b) => b.thinking_budget_tokens);
  const steps: (Call[] | string)[] = [
    [["ls", { dirPath: "src" }]],
    [["ls", { dirPath: "src/requests" }]],
    [read("no/such/file.ts")],
    "I need to look further.",
  ];

  it("has no limit unless the user sets one", async () => {
    world.start = false;
    world.support = support(true);
    const one = start("free");
    await one.say(LOOK, steps);
    expect(new Set(limits(one))).toEqual(new Set([undefined]));
  });
  it("is limited after reads that went well, not in the first step or after a failure", async () => {
    world.start = false;
    world.support = support(true);
    world.budget = { readingThought: 200 };
    const one = start("limited");
    await one.say(LOOK, steps);
    expect(limits(one).slice(0, 4)).toEqual([undefined, 200, 200, undefined]);
  });
  it("is not limited where the server does not take a limit", async () => {
    world.start = false;
    world.support = support(true, false);
    world.budget = { readingThought: 200 };
    const one = start("cannot");
    await one.say(LOOK, steps);
    expect(new Set(limits(one))).toEqual(new Set([undefined]));
  });
});
