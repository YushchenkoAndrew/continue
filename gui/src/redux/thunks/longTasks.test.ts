import type { RuleWithSource } from "core";
import { completion } from "core/util/taskLedger";
import { estimateTokens } from "core/util/tokenEstimate";
import { workspaceChanged } from "core/util/workspaceVersion";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "long-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import {
  flushTasks,
  recordedConversation,
  requestShapes,
  taskReport,
  testRunDue,
} from "../../util/taskExecution";
import { cancelToolCall } from "../slices/sessionSlice";
import { explorer } from "../../util/test/explorer";
import {
  ORDERS_FACTS,
  REQUESTS_FACTS,
  writeLargeRequests,
  cancelReasonReturned,
  ORDERS_FILES,
} from "../../util/test/largeProjects";
import { HOTFIX_RULES } from "../../util/test/hotfixProject";
import { measure } from "../../util/test/measure";
import { Call, createReplay, Step } from "../../util/test/replayHarness";
import {
  NEW_TEST,
  PROJECT,
  REQUEST_TEXT,
} from "../../util/test/requestsProject";
import { SCENARIOS, standIn } from "../../util/test/scenarios";
import type { WireBody } from "../../util/test/wireModel";

/**
 * Long tasks on files as long as real ones, checked in the requests as the server gets them. Tools,
 * Git, storage, masking, compaction, provider and HTTP are real; the model is a stand-in that knows
 * only what is in the request (explorer.ts). It shows that the right context arrives, not that a
 * real model makes good use of it: that is what taskReplay.live.test.ts is for.
 */

const { repo, git, world, start, restart, reset } = createReplay(tmp);
beforeEach(() => {
  vi.stubEnv("NODE_ENV", "replay"); // lifts the limit of 25 steps that tests have
  reset();
  world.testResult = "Tests: 1 passed, 1 total";
  world.rules = [
    {
      name: "House rules",
      source: "rules-block",
      rule: "- Keep the style of the surrounding code.",
    } as RuleWithSource,
  ];
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const SPEC = PROJECT.spec.path;
const read = (filepath: string, a?: number, b?: number): Call => [
  "read_file",
  { filepath, ...(a ? { startLine: a } : {}), ...(b ? { endLine: b } : {}) },
];
const search = (query: string): Call => ["grep_search", { query }];
const ran = (name: string) =>
  world.executed.filter(([n]) => n === name).map(([, a]) => a);
const lines = (file: string) =>
  fs.readFileSync(path.join(repo, file), "utf8").trimEnd().split("\n").length;
const stateOf = (b: WireBody) => {
  const c = b.messages.at(-1)!.content;
  return c.includes("TASK STATE") ? c.slice(c.indexOf("TASK STATE")) : "";
};
const results = (b: WireBody) =>
  b.messages
    .filter((m) => m.role === "tool")
    .map((m) => ({
      id: m.tool_call_id!,
      text: m.content.split("\n\nSystem note (not")[0],
    }));

/** Every call has its result, right after it, under its id; nothing comes from nowhere. */
function pairingProblem({ messages }: WireBody): string | undefined {
  const open: string[] = [];
  for (const [i, m] of messages.entries()) {
    if (m.role === "tool") {
      if (open.shift() !== m.tool_call_id) return `message ${i}: result alone`;
    } else {
      if (open.length > 0) return `message ${i}: a call without its result`;
      for (const c of m.tool_calls ?? []) open.push(c.id);
    }
  }
  return open.length > 0 ? "the last call has no result" : undefined;
}
/** What the model is told is "above" has to be there. */
function falseClaim(b: WireBody): string | undefined {
  for (const { id, text } of results(b)) {
    const ref = /^(E\d+): this was collected already and is above/.exec(
      text,
    )?.[1];
    if (!ref) continue;
    const before = results(b).slice(
      0,
      results(b).findIndex((r) => r.id === id),
    );
    const there = before.some(
      (r) =>
        !/shortened to make room|the same result follows/.test(r.text) &&
        // the very first result has no mark, there is nothing to tell it from
        (ref === "E1" ||
          r.text.includes(`[${ref}]`) ||
          r.text.includes(`[${ref}: `)),
    );
    // the claim is masked like any other result once it is old
    if (!there) return `${ref} is said to be above and is not`;
  }
  return undefined;
}
function soundRequests(bodies: WireBody[]) {
  for (const [n, b] of bodies.entries()) {
    expect(pairingProblem(b), `request ${n}`).toBeUndefined();
    expect(b.messages[0].role, `request ${n}`).toBe("system");
    expect(b.messages[1].role, `request ${n}`).toBe("user");
  }
}

it("the check for pairing finds what it has to find", () => {
  const call = { id: "a", function: { name: "f", arguments: "{}" } };
  const body = (...messages: any[]) => ({ messages }) as WireBody;
  const asks = { role: "assistant", content: "", tool_calls: [call] };
  const result = { role: "tool", content: "x", tool_call_id: "a" };
  expect(pairingProblem(body(asks, result))).toBeUndefined();
  expect(pairingProblem(body(asks))).toContain("no result");
  expect(pairingProblem(body(result))).toContain("alone");
  expect(pairingProblem(body(asks, { role: "user" }, result))).toContain(
    "without",
  );
  expect(
    pairingProblem(body(asks, { ...result, tool_call_id: "b" })),
  ).toContain("alone");
});

describe("A: the reported task", () => {
  it("is finished without looking anything up twice, whatever the habits of the model", async () => {
    SCENARIOS.requests.write(repo, git);
    expect(lines(SPEC)).toBe(447);
    const model = standIn("requests");
    const one = start("one");
    await one.say(REQUEST_TEXT, model.next);
    soundRequests(one.bodies);
    const m = measure(one.bodies, world.executed, lines);

    // no result is larger than its budget; the long file came as an outline
    expect(m.largestResult).toBeLessThanOrEqual(3300);
    const spec = one.outputs().find((o) => o.includes(`${SPEC}: 447 lines`))!;
    expect(spec).toContain("Too long to return as a whole");
    expect(spec).toMatch(/\d+-\d+ test returns the details of a request/);
    // searches say how much there is and were made once; so were the Git questions
    expect(one.outputs().join("\n")).toMatch(/: 1\d\d matches in \d+ files/);
    expect(ran("grep_search").map((a) => a.query)).toEqual([
      "output",
      "answer",
      "output", // the new test has the word in it: a result that changed
    ]);
    expect(ran("git_show")).toHaveLength(1);
    expect(ran("git_log")).toHaveLength(1);
    expect(model.lost).toEqual([]);

    // the ledger knows what was read, in which version, and what came of it
    const t = one.ledger();
    const review = t.reviews.find((r) => r.path === SPEC)!;
    expect(review).toMatchObject({ lines: 447 });
    expect(review.version).toMatch(/^[0-9a-f]{8}$/);
    expect(review.read.some((r) => r.from <= 360 && r.to >= 365)).toBe(true);
    expect(t.findings.map((f) => f.kind)).toContain("convention");

    // done is what was done: the file is there, the test ran after it
    expect(fs.existsSync(path.join(repo, NEW_TEST))).toBe(true);
    expect(ran("run_tests")).toEqual([{ files: [NEW_TEST] }]);
    expect(completion(t)).toEqual({ done: true, open: [] });
    expect(t.status).toBe("completed");
    // every request had the user's words, the state, and room for an answer
    for (const [n, s] of requestShapes("one").entries()) {
      expect(s.hasUserRequest, `request ${n}`).toBe(true);
      expect(s.unpaired).toEqual([]);
      expect(s.trimmed).toBe(false);
      if (n > 1) expect(s.hasTaskState, `request ${n}`).toBe(true);
    }
    expect(m.largestRequest).toBeLessThan(32_768 * 0.85);
  }, 120_000);
});

describe("B: a change through six long files", () => {
  it("reads outlines and the places it needs, keeps them, changes three files and runs the test", async () => {
    SCENARIOS.orders.write(repo, git);
    for (const f of Object.values(ORDERS_FILES)) {
      expect(lines(f)).toBeGreaterThanOrEqual(270);
      expect(lines(f)).toBeLessThanOrEqual(520);
    }
    const model = standIn("orders");
    const one = start("one");
    await one.say(SCENARIOS.orders.text, model.next);
    soundRequests(one.bodies);
    const m = measure(one.bodies, world.executed, lines);
    expect(m.largestResult).toBeLessThanOrEqual(3300);
    // one outline and one place of each, and none of it a second time
    expect(ran("read_file").filter((a) => !a.startLine)).toHaveLength(6);
    expect(ran("read_file").filter((a) => a.startLine)).toHaveLength(6);
    expect(model.lost).toEqual([]);
    // the exact code was in the request when it was changed
    const editing = one.bodies.findIndex((b) =>
      stateOf(b).includes("orders.repository.ts (+"),
    );
    const before = one.bodies[editing - 1].messages.map((x) => x.content);
    expect(before.join("\n")).toContain(
      "return this.db.update('orders', id, { status: 'cancelled' });",
    );
    const text = (f: string) => fs.readFileSync(path.join(repo, f), "utf8");
    expect(text(ORDERS_FILES.repository)).toContain("cancelReason });");
    expect(text(ORDERS_FILES.service)).toContain("markCancelled(id, reason)");
    expect(text(ORDERS_FILES.mapper)).toContain("cancelReason: row.");
    expect(one.ledger().reviews).toHaveLength(6);
    for (const r of one.ledger().reviews)
      expect(estimateTokens(JSON.stringify(r))).toBeLessThan(500);
    expect(one.ledger().status).toBe("completed");
  }, 120_000);
});

describe("the server has less than the config says", () => {
  it.each([16_384, 24_576])(
    "%i tokens: no request is longer, and the task is done",
    async (has) => {
      SCENARIOS.orders.write(repo, git);
      world.contextLength = 131_072;
      world.support = {
        severalCalls: { on: false, from: "template" },
        thinkingBudget: false,
        context: { tokens: has, from: "running", slots: 1 },
        contextLength: has,
        configured: 131_072,
      };
      const model = standIn("orders");
      const one = start("less");
      await one.say(SCENARIOS.orders.text, model.next);
      soundRequests(one.bodies);
      const m = measure(one.bodies, world.executed, lines);
      expect(m.largestRequest).toBeLessThan(has);
      expect(one.ledger().status).toBe("completed");
      expect(taskReport("less")).toContain(
        `Context: ${has} tokens used of ${has} on the server (1 slot), 131072 in config.yaml; config.yaml has more than there is`,
      );
    },
    120_000,
  );
});

describe("C: taking old results out", () => {
  /** Reads of three thousand tokens, one after the other. */
  const reads = (n: number): Step[] =>
    Array.from({ length: n }, (_, i) => [
      read(`src/big-${i}.ts`),
    ]) as unknown as Step[];
  beforeEach(() => {
    writeLargeRequests(repo, git);
    for (let i = 0; i < 12; i++)
      fs.writeFileSync(
        path.join(repo, `src/big-${i}.ts`),
        Array.from(
          { length: 70 },
          (_, k) =>
            `export const value_${i}_${k} = compute(${k}, 'part ${i}');`,
        ).join("\n"),
      );
  });
  const masked = (b: WireBody) =>
    results(b).filter((r) => r.text.includes("shortened to make room"));

  it("happens in batches, keeps the latest rounds and the pairs, and leaves a way back", async () => {
    world.budget = { off: ["compaction"] };
    const one = start("one");
    await one.say(REQUEST_TEXT, [...reads(9), "That is all."]);
    soundRequests(one.bodies);
    const counts = one.bodies.map((b) => masked(b).length);
    // it does not grow by one with every step
    const steps = counts.filter((n, i) => i > 0 && n !== counts[i - 1]);
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.length).toBeLessThanOrEqual(2);
    const b = one.bodies.at(-1)!;
    expect(
      results(b)
        .slice(-4)
        .map((r) => r.text)
        .join(),
    ).not.toContain("shortened to make room");
    // a stub says what it was, which version, and how to get it back
    const stub = masked(b)[0].text;
    expect(stub).toMatch(
      /^\[E1, shortened to make room: read_file src\/big-0\.ts lines 1-70 of 70, version \w{8}, file review FR1\./,
    );
    expect(stub).toContain('get_task_state evidence="E1"');
    // and the state does not say that it is there
    expect(stateOf(b)).toMatch(/Not in full in this conversation any more: E1/);
    expect(stateOf(b)).toContain("FR1 src/big-0.ts");
  }, 60_000);

  it("what is asked for again comes back, only the part that is needed", async () => {
    const one = start("one");
    await one.say(REQUEST_TEXT, [
      ...reads(9),
      [read("src/big-0.ts", 40, 44)],
      [["get_task_state", { evidence: "E1", find: "value_0_57 " }]],
      [["get_task_state", { review: "src/big-0.ts" }]],
      "That is all.",
    ]);
    const [range, found, review] = one.outputs().slice(-3);
    expect(range).toContain("collected earlier, so nothing was run");
    expect(range).toContain("value_0_40");
    expect(range).not.toContain("value_0_60");
    expect(range).not.toContain("above");
    expect(found).toContain("value_0_57");
    expect(estimateTokens(found)).toBeLessThan(600);
    expect(review).toMatch(/^FR1 src\/big-0\.ts \(70 lines, version/);
    expect(ran("read_file")).toHaveLength(9);
  }, 60_000);

  it("a gain that is too small changes nothing", async () => {
    world.budget = { mask: 0.3, minReclaim: 9000 };
    const one = start("one");
    await one.say(REQUEST_TEXT, [...reads(3), "That is all."]);
    expect(one.bodies.every((b) => masked(b).length === 0)).toBe(true);
  }, 60_000);

  it("what could not be had back stays, whatever its age", async () => {
    world.budget = { off: ["compaction"] };
    world.testResult = `Tests: 1 passed, 1 total\n${Array.from({ length: 90 }, (_, i) => `  case ${i} took 3 ms`).join("\n")}`;
    const one = start("one");
    await one.say(`Run the tests of ${SPEC}.`, [
      [["run_tests", { files: [SPEC] }]],
      ...reads(2),
      "They pass.",
    ]);
    const history = JSON.parse(JSON.stringify(one.session().history));
    // the conversation is opened again: its results are in the conversation, but kept nowhere else
    restart("one");
    const two = start("two", history);
    await two.say("continue", [...reads(9), "That is all."]);
    const b = two.bodies.at(-1)!;
    expect(masked(b).length).toBeGreaterThan(0);
    const command = results(b)[0].text;
    expect(command).toContain("case 89 took");
    expect(command).not.toContain("shortened");
  }, 60_000);

  it("the last failure stays until something is done about it", async () => {
    world.budget = { off: ["compaction"] };
    world.testResult = `Tests: 1 failed, 1 total\n${"  at Object.<anonymous> (test/a.spec.ts:1:1)\n".repeat(40)}`;
    const one = start("one");
    await one.say(REQUEST_TEXT, [
      [["create_new_file", { filepath: NEW_TEST, contents: "// t\n" }]],
      [["run_tests", { files: [NEW_TEST] }]],
      ...reads(9),
      "That is all.",
    ]);
    const b = one.bodies.at(-1)!;
    expect(masked(b).length).toBeGreaterThan(0);
    const run = results(b).find((r) => r.text.includes("npx jest"))!;
    expect(run.text).toContain("1 failed, 1 total");
    expect(run.text).not.toContain("shortened");
    expect(stateOf(b)).toMatch(/FAILED \(.*\) \[E\d+\]/);
  }, 60_000);
});

describe("C2: with a recorded task every file is kept once, in full", () => {
  const file = (i: number) => `src/part-${i}.ts`;
  const line = (i: number, k: number) =>
    `export const value_${i}_${k} = compute(${k}, 'part ${i}');`;
  beforeEach(() => {
    writeLargeRequests(repo, git);
    for (let i = 0; i < 26; i++)
      fs.writeFileSync(
        path.join(repo, file(i)),
        Array.from({ length: 40 }, (_, k) => line(i, k)).join("\n"),
      );
  });
  const reads = (from: number, to: number): Step[] =>
    Array.from({ length: to - from }, (_, i) => [read(file(from + i))]);
  const all = (b: WireBody) =>
    b.messages
      .filter((m) => m.role !== "assistant")
      .map((m) => m.content)
      .join("\n");
  const record = (b: WireBody) =>
    b.messages[1].content.includes("was replaced by this record")
      ? b.messages[1].content
      : "";

  it("nothing is shortened before; after it all lines are still there, none twice", async () => {
    world.contextLength = 24_576;
    const one = start("kept");
    const looked: Step[] = [
      "compute",
      "value_",
      "part ",
      "export",
      "const",
      "(1",
      "(2",
      "(3",
      "_3",
    ].map((word) => [search(word)]);
    await one.say(REQUEST_TEXT, [...reads(0, 3), ...looked, "That is all."]);
    soundRequests(one.bodies);
    const at = one.bodies.findIndex((b) => record(b));
    expect(at).toBeGreaterThan(5);
    for (const [n, b] of one.bodies.entries()) {
      const text = all(b);
      expect(text).not.toContain("shortened to make room");
      for (let i = 0; i < Math.min(n, 3); i++)
        for (const k of [0, 17, 39])
          expect(
            text.split(`${k + 1}| ${line(i, k)}`).length - 1,
            `${n}: ${i}/${k}`,
          ).toBe(1);
    }
    // and it is known to be there: the state does not call it missing, a repeated call points to it
    const last = one.bodies.at(-1)!;
    expect(record(last)).toMatch(/^E1 src\/part-0\.ts, lines 1-40, all/m);
    expect(stateOf(last)).not.toMatch(/Not in full[^\n]*E1\b/);
    await one.say("go on", [[read(file(0))], [read(file(0), 5, 9)], "ok"]);
    expect(one.outputs().at(-2)).toContain("in the record at the beginning");
    expect(ran("read_file")).toHaveLength(3);
  }, 60_000);

  it("a second record begins like the first one, which the server has processed", async () => {
    world.contextLength = 24_000;
    const one = start("again");
    await one.say(REQUEST_TEXT, [...reads(0, 26), "That is all."]);
    const records = [...new Set(one.bodies.map(record).filter(Boolean))];
    expect(records.length).toBeGreaterThan(1);
    const files = (r: string) =>
      [...r.matchAll(/^E\d+ (src\/part-\d+\.ts)/gm)].map((m) => m[1]);
    expect(files(records[1]).slice(0, files(records[0]).length)).toEqual(
      files(records[0]),
    );
  }, 60_000);

  it("what a command returned is taken along, it is not run again to be seen", async () => {
    world.testResult = `Tests: 1 failed, 1 total\n${"  at Object.<anonymous> (test/a.spec.ts:1:1)\n".repeat(40)}`;
    const one = start("command");
    await one.say(REQUEST_TEXT, [
      [["create_new_file", { filepath: NEW_TEST, contents: "// t\n" }]],
      [["run_tests", { files: [NEW_TEST] }]],
      ...reads(0, 24),
      "That is all.",
    ]);
    const b = one.bodies.at(-1)!;
    expect(record(b)).toContain("1 failed, 1 total");
  }, 60_000);
});

describe("deciding", () => {
  it("many steps without a change: decide, or ask the user; not one more thing that is missing", async () => {
    SCENARIOS.wide.write(repo, git);
    world.contextLength = 65_536;
    const one = start("one");
    await one.say(SCENARIOS.wide.text, standIn("wide").next);
    const notes = one.bodies.map(stateOf);
    expect(
      notes.some((n) => n.includes("ask the user once with ask_user")),
    ).toBe(true);
    expect(notes.join("\n")).not.toContain("name the one specific thing");
    // the title of the ticket, not "create me a test"
    expect(one.ledger().deliverable).toContain("HOT - FIX");
  }, 120_000);

  it("the second reported run: with 64K everything that was read is there when the test is written", async () => {
    SCENARIOS.wide.write(repo, git);
    world.contextLength = 65_536;
    world.rules = [
      { name: "NestJS", source: "rules-block", rule: HOTFIX_RULES },
    ];
    const model = standIn("wide");
    const one = start("one");
    await one.say(SCENARIOS.wide.text, model.next);
    expect(model.lost).toEqual([]);
    expect(one.ledger().metrics.compactions).toBeLessThanOrEqual(2);
    expect(one.ledger().metrics.condensed).toBe(0);
    expect(one.ledger().status).toBe("completed");
  }, 120_000);
});

describe("running a new test is the user's decision, so the user is asked", () => {
  const NOTE =
    "Tests are not run automatically; needs user to run the command or explicitly ask for it.";
  const PLAN = ["Add the new test case", "Run the test to verify"];
  const write: Step = [
    ["create_new_file", { filepath: NEW_TEST, contents: "// t\n" }],
  ];
  const plan: Step = [
    ["update_plan", { objective: "o", steps: PLAN.map((text) => ({ text })) }],
  ];
  const block: Step = [
    [
      "update_plan",
      {
        set: [
          { step: 1, status: "done" },
          { step: 2, status: "blocked", note: NOTE },
        ],
      },
    ],
  ];
  const run: Step = [["run_tests", { files: [NEW_TEST] }]];
  const last = (one: ReturnType<typeof start>) =>
    one
      .session()
      .history.flatMap((h) => h.toolCallStates ?? [])
      .at(-1)!;
  beforeEach(() => {
    writeLargeRequests(repo, git);
    world.policies = { run_tests: "allowedWithPermission" };
    world.testResult = "Tests: 1 passed, 1 total";
    world.rules = [
      {
        name: "House rules",
        source: "rules-block",
        rule: "- Do not run or write tests unless explicitly asked.",
      },
    ];
  });

  it("a step that waits for permission is not marked blocked; the call that asks is named", async () => {
    const one = start("ask-1");
    await one.say(REQUEST_TEXT, [plan, write, block, run, "never reached"]);
    expect(one.outputs().join("\n")).toContain(
      `Not marked blocked. The test is written and was not run, and the user was not asked about it. Call run_tests files=["${NEW_TEST}"] now.`,
    );
    // the chat shows it with Accept and Reject; nothing ran
    expect(last(one).toolCall.function.name).toBe("run_tests");
    expect(last(one).status).toBe("generated");
    expect(ran("run_tests")).toEqual([]);
    expect(one.ledger().status).toBe("waiting");
  }, 60_000);

  it("an answer without a word to the user about the run is not the end either", async () => {
    const one = start("ask-2");
    await one.say(REQUEST_TEXT, [write, "The test was added.", run]);
    expect(last(one).toolCall.function.name).toBe("run_tests");
    expect(last(one).status).toBe("generated");
  }, 60_000);

  it("a no is an answer: it is not asked again", async () => {
    const one = start("ask-3");
    await one.say(REQUEST_TEXT, [plan, write, run]);
    one.store.dispatch(
      cancelToolCall({ toolCallId: last(one).toolCallId }) as any,
    );
    const { history } = one.session();
    expect(
      testRunDue("ask-3", history, { runTests: "asks", askUser: true }),
    ).toBeUndefined();
  }, 60_000);

  it("a real obstacle can be reported: the run was tried", async () => {
    world.policies = {};
    world.fail = (name) =>
      name === "run_tests" ? "No test runner detected" : undefined;
    const one = start("ask-4");
    await one.say(REQUEST_TEXT, [
      plan,
      write,
      run,
      block,
      "It needs a runner.",
    ]);
    expect(one.outputs().join("\n")).not.toContain("Not marked blocked");
    expect(one.ledger().status).toBe("blocked");
  }, 60_000);

  it("without that tool ask_user is named, and who asked for no run gets none", async () => {
    world.policies = { run_tests: "disabled" };
    const one = start("ask-5");
    await one.say(REQUEST_TEXT, [write, "Added.", "Added.", "Added."]);
    const due = (runTests?: "asks") =>
      testRunDue("ask-5", one.session().history, { runTests, askUser: true });
    expect(due()).toContain("with ask_user whether to run");
    const two = start("ask-6");
    await two.say(`${REQUEST_TEXT}\n\nDo not run the test.`, [write, "Added."]);
    expect(
      testRunDue("ask-6", two.session().history, {
        runTests: "asks",
        askUser: true,
      }),
    ).toBeUndefined();
  }, 60_000);
});

describe("D: replacing the older conversation", () => {
  const long = (i: number): Step => [
    [
      "create_new_file",
      {
        filepath: `src/new-${i}.ts`,
        contents: `${`export const a${i} = 1; // ${"x".repeat(60)}\n`.repeat(90)}`,
      },
    ],
  ];
  /** What fills it are the model's own calls, which cannot be masked. */
  const steps = (n: number): Step[] =>
    Array.from({ length: n }, (_, i) => long(i));

  it("goes by the record: request, state, changes; and says what comes next", async () => {
    writeLargeRequests(repo, git);
    const one = start("one");
    await one.say(REQUEST_TEXT, [
      [["git_show", { rev: "HEAD" }]],
      [read(SPEC, 360, 365)],
      ...steps(11),
      "That is all.",
    ]);
    soundRequests(one.bodies);
    const t = one.ledger();
    expect(t.metrics.compactions).toBeGreaterThan(0);
    // no model was asked to summarise
    expect(world.compactions).toEqual([]);
    const after = one.bodies.filter((b) =>
      b.messages[1].content.includes("was replaced by this record"),
    );
    expect(after.length).toBeGreaterThan(0);
    for (const b of after) {
      // the user's words as they were, and nothing twice
      expect(b.messages[1].content).toContain(REQUEST_TEXT);
      const all = b.messages.map((m) => m.content).join("\n");
      expect(all.split("TASK STATE (kept").length).toBe(2);
      const state = stateOf(b);
      expect(state).toContain("Done when: ");
      expect(state).toContain("src/new-0.ts");
      expect(state).toMatch(/\nNext: \S/);
      expect(falseClaim(b)).toBeUndefined();
      // the instructions and tools are the same: the server has them already
      expect(b.messages[0].content).toBe(one.bodies[0].messages[0].content);
    }
    expect(t.changes).toHaveLength(11);
    // the ids in the record lead somewhere
    const refs = after[0].messages[1].content.match(/^E\d+(?= )/gm) ?? [];
    expect(refs.length).toBeGreaterThan(0);
    await one.say("go on", [
      [["get_task_state", { evidence: refs[0] }]],
      "That is all.",
    ]);
    expect(one.outputs().at(-1)).not.toContain("There is no result");
  }, 60_000);

  it("a record that does not hold up does not replace anything", async () => {
    writeLargeRequests(repo, git);
    const one = start("one");
    await one.say(REQUEST_TEXT, [
      [read(SPEC, 360, 365)],
      long(0),
      long(1),
      long(2),
      "That is all.",
    ]);
    const { history } = one.session();
    const good = recordedConversation("one", history, 6)!;
    expect(good.problem).toBeUndefined();
    const t = one.ledger();
    const request = t.request;
    t.request = "Something else that nobody asked for in this conversation";
    expect(recordedConversation("one", history, 6)!.problem).toBe(
      "the request is missing",
    );
    t.request = request;
    t.changes[0].files = Array.from({ length: 1 }, () => "<tool_call>");
    t.findings.push({ kind: "fact", text: "x" });
    expect(recordedConversation("one", history, 6)!.problem).toBeUndefined();
  }, 60_000);
});

describe("E: repetitions", () => {
  beforeEach(() => writeLargeRequests(repo, git));

  it("asking for a long search again gives the next page, not the same one", async () => {
    const one = start("one");
    await one.say(REQUEST_TEXT, [
      [search("output")],
      [search("output")],
      [search("Output")],
      "That is all.",
    ]);
    expect(ran("grep_search")).toHaveLength(1);
    const [first, second, third] = one.outputs();
    expect(first).toContain("page 1 of");
    expect(second).toContain("This is the next one; nothing was run");
    expect(second).toContain("page 2 of");
    expect(third).toContain("page 3 of");
    const hits = (s: string): string[] => s.match(/^\d+: .*$/gm) ?? [];
    expect(hits(second).some((h) => hits(first).includes(h))).toBe(false);
  }, 60_000);

  it("a part of a range that was read, a wider one, a changed file", async () => {
    const one = start("one");
    await one.say(REQUEST_TEXT, [
      [read(SPEC, 300, 340)],
      [read(SPEC, 310, 320)], // in front of the model
      [read(SPEC, 355, 365)], // another place
      "ok",
    ]);
    expect(ran("read_file")).toHaveLength(2);
    expect(one.outputs()[1]).toContain("is above in this conversation");
    expect(falseClaim(one.bodies.at(-1)!)).toBeUndefined();
    const file = path.join(repo, SPEC);
    fs.appendFileSync(file, "// changed\n");
    workspaceChanged([pathToFileURL(file).toString()], false);
    await one.say("continue", [[read(SPEC, 310, 320)], "ok"]);
    expect(ran("read_file")).toHaveLength(3);
    // what was known about the old version is not mixed with the new one
    const [review] = one.ledger().reviews;
    expect(review.stale).toBeUndefined();
    expect(review.read).toHaveLength(1);
  }, 60_000);

  it("an outline says what the task has read of the file already", async () => {
    const one = start("one");
    await one.say(REQUEST_TEXT, [
      [read(SPEC, 360, 365)],
      [
        [
          "save_task_state",
          { findings: [`${SPEC} asks for the details by the id of the seed`] },
        ],
      ],
      [read(SPEC)],
      "ok",
      "ok",
    ]);
    const outline = one.outputs()[2];
    expect(outline).toContain("Too long to return as a whole");
    expect(outline).toMatch(
      // with the line of the group it is in
      /\[Known from this task: FR1 .*read 359-365 \(E1\)/,
    );
    expect(outline).toContain("asks for the details by the id of the seed");
  }, 60_000);

  it("six calls that bring nothing: the next request asks for a summing-up, without another request", async () => {
    const one = start("one");
    const known: Step[] = [
      [read(SPEC, 359, 366)],
      [["git_show", { rev: "HEAD" }]],
      [["git_log", { limit: 5 }]],
    ];
    const n = await one.say(REQUEST_TEXT, [
      ...known,
      ...known,
      ...known,
      "I will write the test now.",
      "ok",
    ]);
    const asked = one.bodies.filter((b) =>
      stateOf(b).includes("STOP AND SUM UP"),
    );
    expect(asked.length).toBeGreaterThan(0);
    const note = stateOf(asked[0]);
    expect(note).toContain("the last 6 calls brought nothing new");
    expect(note).toContain(`${SPEC} were read`);
    expect(note).toContain("What is still to be met: The test is written");
    expect(note).toContain("Suggested: ");
    expect(one.bodies).toHaveLength(n);
    for (const name of ["read_file", "git_show", "git_log"])
      expect(ran(name)).toHaveLength(1);
  }, 60_000);

  it("a conversation that fills up again and again without progress is handed over, then ended", async () => {
    // nearly nothing fits next to the tools and the rules
    world.contextLength = 13_000;
    const one = start("one");
    let i = 0;
    const n = await one.say(REQUEST_TEXT, () =>
      i < 60
        ? [read(SPEC, 1 + ((i * 37) % 400), 1 + ((i++ * 37) % 400) + 36)]
        : "I give up.",
    );
    expect(n).toBeLessThan(60);
    const t = one.ledger();
    const events = t.events.filter((e) => e.kind === "compaction");
    expect(events.map((e) => e.text).join("\n")).toContain(
      "continued from the recorded state",
    );
    // the task is not dropped
    expect(t.status).not.toBe("completed");
    expect(t.request).toContain("I want you to create an autotest");
    soundRequests(one.bodies);
  }, 90_000);
});

describe("F: starting over from the state alone", () => {
  it("the next step is the right one, and nothing is investigated again", async () => {
    writeLargeRequests(repo, git);
    const one = start("one");
    const [spec, controller] = REQUESTS_FACTS;
    await one.say(REQUEST_TEXT, [
      [["git_show", { rev: "HEAD" }]],
      [search("output")],
      [
        [
          "update_plan",
          {
            steps: [
              {
                text: "Read how the request tests are written",
                status: "done",
              },
              { text: "Create the regression test", status: "in_progress" },
              { text: "Run the new test", status: "pending" },
            ],
          },
        ],
      ],
      [read(SPEC)],
      [read(SPEC, 360, 365)],
      [read(controller.file)],
      [
        [
          "save_task_state",
          {
            findings: [`${SPEC} shows how details are requested (E4)`],
            decisions: [
              "Use the seed of the details test: it has an output field",
            ],
            dead_ends: ["GET /v1/outputs does not exist"],
          },
        ],
      ],
      "stop",
      "stop",
    ]);
    await flushTasks();
    // everything but the disk is gone: conversation, results, what was masked
    restart("one");
    world.executed = [];
    const model = explorer({
      facts: [spec],
      habits: [],
      work: [
        {
          step: [
            ["create_new_file", { filepath: NEW_TEST, contents: "// test\n" }],
          ],
        },
        { step: [["run_tests", { files: [NEW_TEST] }]] },
        {
          step: [
            [
              "update_plan",
              {
                set: [
                  { step: 2, status: "done" },
                  { step: 3, status: "done" },
                ],
              },
            ],
          ],
        },
      ],
    });
    const two = start("two");
    await two.say("continue", model.next);
    const first = two.bodies[0].messages.map((m) => m.content).join("\n");
    expect(first).toContain("Check that GET /v1/requests/:id returns");
    const state = stateOf(two.bodies[0]);
    expect(state).toContain("2. [in_progress] Create the regression test");
    expect(state).toContain("Use the seed of the details test");
    expect(state).toContain("GET /v1/outputs does not exist");
    expect(state).toContain("shows how details are requested");
    expect(state).toMatch(/\nNext: Create the regression test/);
    // the source it needs came with it or was read by its lines, never as a search again
    const calls = world.executed.map(([n]) => n);
    expect(calls).not.toContain("grep_search");
    expect(calls).not.toContain("git_show");
    expect(calls.slice(-3)).toEqual([
      "create_new_file",
      "run_tests",
      "update_plan",
    ]);
    expect(two.ledger().status).toBe("completed");
  }, 60_000);
});

it("diagnostics say where the tokens are, and hold no text of the project", async () => {
  writeLargeRequests(repo, git);
  const one = start("one");
  await one.say(REQUEST_TEXT, [
    [read(SPEC, 360, 365)],
    [search("output")],
    "ok",
    "ok",
  ]);
  const shape = requestShapes("one").at(-1)!;
  expect(shape.parts!.tools).toBeGreaterThan(3000);
  expect(shape.parts!.results).toBeGreaterThan(500);
  expect(shape.parts!.state).toBeGreaterThan(100);
  expect(shape.state).toBeGreaterThan(1);
  expect(shape.served!.tokens).toBeGreaterThan(3000);
  const report = taskReport("one")!;
  expect(report).toMatch(/server: \d+ tokens/);
  expect(report).toContain(`FR1 ${SPEC}`);
  for (const secret of ["client.get(", "seed.id", "output_3_4"])
    expect(JSON.stringify(shape) + report).not.toContain(secret);
}, 60_000);

it("ORDERS_FACTS are where the project has them", () => {
  SCENARIOS.orders.write(repo, git);
  for (const f of [...ORDERS_FACTS])
    expect(fs.readFileSync(path.join(repo, f.file), "utf8")).toContain(f.needs);
});

describe("H: a server that can only go back to a checkpoint", () => {
  const apart = (b: WireBody) =>
    b.messages.at(-1)!.role === "user" && b.messages.at(-2)?.role === "tool";
  /** What it had to process again of what it had already, in requests that only grew. */
  const again = (n: number) => {
    const served = requestShapes("one")
      .slice(-n)
      .map((s) => s.served!);
    return served.slice(1).map((s, i) => served[i].tokens - s.cached!);
  };

  it("gets the state in a message of its own as soon as its cache stands still", async () => {
    SCENARIOS.orders.write(repo, git);
    world.checkpoints = {};
    // a state that is long from the start
    world.budget = { state: 1000, off: ["short"] };
    world.thinking = (n) => `Step ${n}: what is known decides what is next.`;
    const model = standIn("orders");
    const one = start("one");
    await one.say(SCENARIOS.orders.text, model.next);
    const from = one.bodies.findIndex(apart);
    expect(from).toBeGreaterThan(1);
    // it takes a state that is longer than what lies behind the last checkpoint, and two requests
    expect(from).toBeLessThan(18);
    for (const [n, b] of one.bodies.entries()) {
      expect(pairingProblem(b), `request ${n}`).toBeUndefined();
      // it is there once, wherever it is
      const all = b.messages.map((m) => m.content).join("\n");
      expect(all.split("System note (not").length - 1).toBeLessThanOrEqual(1);
      if (n >= from && b.messages.at(-2)?.role === "tool") {
        expect(apart(b), `request ${n}`).toBe(true);
        expect(b.messages.at(-1)!.content).toContain("not from the user");
        expect(stateOf(b)).toContain("TASK STATE");
      }
    }
    // from then on only the state and what came after it is processed again; masking excepted
    const later = again(one.bodies.length).slice(from + 1);
    expect(later.filter((n) => n < 1500).length).toBeGreaterThanOrEqual(
      later.length - 1,
    );
    expect(model.lost).toEqual([]);
    expect(one.ledger().status).toBe("completed");
    expect(taskReport("one")).toContain("state in its own message");
    // the conversation itself knows nothing of it
    expect(JSON.stringify(one.session().history)).not.toContain("System note");
  }, 120_000);

  // The run of 29 December, 22:36: "run the tests" as a second message took 104 seconds until the
  // first token. A rule for test files was in the system message and left it, and the reasoning of
  // the first turn was dropped, so nothing of 52,000 tokens could be taken from the cache.
  it("a second message of the user does not have everything processed again", async () => {
    const RULE = "RULE-FOR-TESTS: use the factories.";
    for (const refuses of [false, true]) {
      reset();
      SCENARIOS.orders.write(repo, git);
      world.testResult = "Tests: 1 passed, 1 total";
      world.contextLength = 65_536;
      world.checkpoints = { refuses };
      world.thinking = (n) => `Thought ${n}: what is known decides the next.`;
      world.rules = [
        { name: "Always", source: "rules-block", rule: "Be brief." },
        {
          name: "Tests",
          source: "rules-block",
          globs: "**/*spec.ts",
          rule: RULE,
        },
      ];
      const id = `followup-${refuses}`;
      const one = start(id);
      await one.say(SCENARIOS.orders.text, standIn("orders").next);
      const n = one.bodies.length;
      await one.say("Run the test again, please.", [
        [["run_tests", { files: [SPEC] }]],
        "It passed.",
      ]);
      expect(one.bodies.length).toBeGreaterThan(n + 1);
      // the start of the request is the same from the first request to the last
      const systems = new Set(one.bodies.map((b) => b.messages[0].content));
      expect(systems.size).toBe(1);
      expect([...systems][0]).toContain("Be brief.");
      // the rule is there from where a file made it apply, once, and stays there
      const times = one.bodies.map(
        (b) =>
          b.messages
            .map((m) => m.content)
            .join("\n")
            .split(RULE).length - 1,
      );
      expect(times[0]).toBe(0);
      expect(times.slice(times.indexOf(1))).toEqual(
        times.slice(times.indexOf(1)).map(() => 1),
      );
      const holder = (b: WireBody) =>
        b.messages.findIndex((m) => m.content.includes(RULE));
      expect(holder(one.bodies[n])).toBe(holder(one.bodies[n - 1]));
      const thoughts = one.bodies[n].messages.filter((m) =>
        m.reasoning_content?.includes("Thought"),
      ).length;
      const [before, after] = requestShapes(id)
        .slice(n - 1, n + 1)
        .map((x) => x.served!);
      const again = after.tokens - after.cached!;
      if (refuses) expect(thoughts).toBe(0);
      else {
        expect(thoughts).toBeGreaterThan(5);
        expect(before.tokens).toBeGreaterThan(15_000);
        expect(again).toBeLessThan(3000);
      }
      console.log(`[followup] refuses=${refuses} ${after.tokens} ${again}`);
    }
  }, 120_000);

  it("keeps it in the result where the template takes nothing else, or the config says so", async () => {
    for (const [checkpoints, budget] of [
      [{ refuses: true }, undefined],
      [{}, { statePlace: "tail" }],
    ] as const) {
      reset();
      SCENARIOS.orders.write(repo, git);
      world.testResult = "Tests: 1 passed, 1 total";
      world.checkpoints = checkpoints;
      world.budget = budget;
      const one = start("one");
      await one.say(SCENARIOS.orders.text, standIn("orders").next);
      expect(one.bodies.length).toBeGreaterThan(10);
      expect(one.bodies.some(apart)).toBe(false);
      expect(one.ledger().status).toBe("completed");
    }
  }, 180_000);

  it("has it there from the first step if the config says so", async () => {
    writeLargeRequests(repo, git);
    world.budget = { statePlace: "message" };
    const one = start("one");
    await one.say(REQUEST_TEXT, [
      [read(SPEC, 1, 20)],
      [read(SPEC, 360, 365)],
      "That is all.",
    ]);
    // the first result comes before there is a state
    expect(one.bodies.slice(2).every(apart)).toBe(true);
  }, 60_000);
});

it("the made-up editor can do what the tools for looking around need", async () => {
  SCENARIOS.orders.write(repo, git);
  const one = start("one");
  await one.say(SCENARIOS.orders.text, [
    [["ls", { dirPath: "test" }]],
    [["file_glob_search", { pattern: "**/*order*" }]],
    [["project_map", {}]],
    [["prepare_context", { task: "cancel an order with a reason" }]],
    [read("test/support/orders.fixture.ts")],
    "That is all.",
  ]);
  const [ls, glob, map, context, fixture] = one.outputs();
  expect(ls).toContain("support");
  expect(glob).toContain("src/orders/orders.service.ts");
  expect(glob).toContain("test/support/orders.fixture.ts");
  expect(map).toContain("orders");
  expect(context).toContain("orders.service.ts");
  expect(fixture).toContain("export function createOrdersFixture");
  for (const s of one.session().history)
    for (const c of s.toolCallStates ?? []) expect(c.status).toBe("done");
}, 60_000);

describe("I: the reported task, with rules that take 3,000 tokens of every request", () => {
  const play = async () => {
    SCENARIOS.hotfix.write(repo, git);
    world.testResult = "Tests: 1 passed, 1 total";
    world.rules = [
      {
        name: "NestJS Test Engineer",
        source: "rules-block",
        rule: HOTFIX_RULES,
      },
    ];
    world.thinking = (step) =>
      Array.from(
        { length: 14 },
        (_, i) => `Step ${step}, thought ${i}: what follows from the files?`,
      ).join(" ");
    const model = standIn("hotfix");
    const one = start("one");
    await one.say(SCENARIOS.hotfix.text, model.next);
    return { model, one, m: one.ledger().metrics };
  };

  it("does not go round in circles for source that was taken out", async () => {
    const { model, one, m } = await play();
    // it was 10 times, and the task ended blocked, before the limits followed the room that is left
    expect(model.lost).toEqual([]);
    expect(m.compactions).toBeLessThanOrEqual(7);
    // a file that was not read yet is never refused
    expect(one.outputs().join("\n")).not.toContain("lookups were made");
    expect(one.bodies.length).toBeLessThan(32);
    expect(world.executed.map(([n]) => n)).toContain("run_tests");
    expect(one.ledger().status).toBe("completed");
    for (const [n, b] of one.bodies.entries())
      expect(pairingProblem(b), `request ${n}`).toBeUndefined();
  }, 120_000);

  it("with 64K nothing has to be fetched twice", async () => {
    world.contextLength = 65_536;
    const { model, m } = await play();
    expect(model.lost).toEqual([]);
    expect(m.compactions).toBe(0);
  }, 120_000);
});

it("the verdict on the orders task comes from running the code", async () => {
  SCENARIOS.orders.write(repo, git);
  expect(await cancelReasonReturned(repo)).toBe(false);
  const edit = (file: string, from: string, to: string) => {
    const p = path.join(repo, file);
    fs.writeFileSync(
      p,
      fs.readFileSync(p, "utf8").replace(from, () => to),
    );
  };
  // as Qwen4 did it: another name in the database, and only there if it was given
  edit(
    ORDERS_FILES.service,
    "markCancelled(id);",
    "markCancelled(id, reason);",
  );
  edit(
    ORDERS_FILES.repository,
    "async markCancelled(id: string) {\n    return this.db.update('orders', id, { status: 'cancelled' });",
    "async markCancelled(id: string, reason?: string) {\n    return this.db.update('orders', id, { status: 'cancelled', cancel_reason: reason });",
  );
  expect(await cancelReasonReturned(repo)).toBe(false);
  edit(
    ORDERS_FILES.mapper,
    "return { id: row.id, status: row.status, total: row.total };",
    "const order: OrderResponse = { id: row.id, status: row.status, total: row.total };\n  if (row.cancel_reason) order.cancelReason = row.cancel_reason;\n  return order;",
  );
  expect(await cancelReasonReturned(repo)).toBe(true);
});
