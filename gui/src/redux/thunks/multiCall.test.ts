import { completion } from "core/util/taskLedger";
import { toolHealth } from "core/util/toolHealth";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "multi-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import { Call, createReplay, SPEC } from "../../util/test/replayHarness";
import type { WireBody } from "../../util/test/wireModel";
import { answerAgentQuestion } from "./answerAgentQuestion";
import { cancelStream } from "./cancelStream";
import { callToolById } from "./callToolById";
import { saveCurrentSession } from "./session";

/**
 * Several tool calls in one answer: request, provider, HTTP, stream, dispatch, tools, evidence and
 * the next request are real; what the model asks for is written here.
 */

const { repo, world, start, reset } = createReplay(tmp);
const files = ["one", "two", "three", "four", "five", "six", "seven", "eight"];
const file = (n: string) => `src/${n}.ts`;
const content = (n: string) => `export const ${n} = "${n} as it was";\n`;
const read = (n: string): Call => ["read_file", { filepath: file(n) }];
const edit = (n: string, from: string, to: string): Call => [
  "multi_edit",
  { filepath: file(n), edits: [{ old_string: from, new_string: to }] },
];
const create = (name: string): Call => [
  "create_new_file",
  { filepath: name, contents: "// t\n" },
];
const onDisk = (n: string) => fs.readFileSync(path.join(repo, file(n)), "utf8");

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "replay");
  reset();
  world.contextLength = 65_536;
  world.testResult = "Tests: 1 passed, 1 total";
  for (const n of files) fs.writeFileSync(path.join(repo, file(n)), content(n));
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const calls = (one: ReturnType<typeof start>) =>
  one.session().history.flatMap((h) => h.toolCallStates ?? []);
const at = (what: "start" | "end", name: string, filepath?: string) =>
  world.timeline.findIndex(
    ([w, n, a]) =>
      w === what && n === name && (!filepath || a.filepath === filepath),
  );
const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Each call of the last answer has its own result, in the order of the calls. */
function resultsBelong(b: WireBody) {
  const i = b.messages.findLastIndex((m) => m.tool_calls?.length);
  const ids = b.messages[i].tool_calls!.map((c) => c.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(
    b.messages
      .slice(i + 1)
      .filter((m) => m.role === "tool")
      .map((m) => m.tool_call_id),
  ).toEqual(ids);
  return b.messages.slice(i + 1).filter((m) => m.role === "tool");
}
const QUESTION = "What do the files in src say?";
const TASK = "Change src/one.ts and src/two.ts so that they say 'new'.";

describe("the calls arrive", () => {
  it.each(["one-chunk", "small", "in-turns"] as const)(
    "all of them, each with its arguments: %s",
    async (pieces) => {
      world.pieces = pieces;
      const one = start(`arrive-${pieces}`);
      const asked = await one.say(QUESTION, [files.map(read), "Done."]);
      expect(asked).toBe(2); // eight results, one more request
      expect(world.executed.map(([, a]) => a.filepath).sort()).toEqual(
        files.map(file).sort(),
      );
      const results = resultsBelong(one.bodies[1]);
      results.forEach((m, i) =>
        expect(m.content).toContain(`${files[i]} as it was`),
      );
    },
  );

  it.each(["one-chunk", "small", "in-turns"] as const)(
    "two edits of one answer are both made: %s",
    async (pieces) => {
      world.pieces = pieces;
      const one = start(`edits-${pieces}`);
      await one.say(TASK, [
        [read("one"), read("two")],
        [
          edit("one", "one as it was", "new"),
          edit("two", "two as it was", "new"),
        ],
        "Changed.",
      ]);
      expect(onDisk("one")).toContain('"new"');
      expect(onDisk("two")).toContain('"new"');
    },
  );

  it("a server that gives every call the same id, also in later answers", async () => {
    world.callId = () => "call_0";
    const one = start("same-id");
    await one.say(TASK, [[read("one"), read("two")], [read("three")], "Done."]);
    const ids = calls(one).map((c) => c.toolCallId);
    expect(new Set(ids).size).toBe(3);
    const [a, b] = resultsBelong(one.bodies[1]);
    expect(a.content).toContain("one as it was");
    expect(b.content).toContain("two as it was");
    expect(resultsBelong(one.bodies[2])[0].content).toContain(
      "three as it was",
    );
  });

  it("arguments that are cut off are not run, the others are", async () => {
    const one = start("cut-off");
    await one.say(TASK, [
      [
        read("one"),
        ["read_file", '{"filepath": "src/tw' as any],
        read("three"),
      ],
      "Done.",
    ]);
    expect(world.executed.map(([, a]) => a.filepath)).toEqual([
      file("one"),
      file("three"),
    ]);
    expect(calls(one).map((c) => c.status)).toEqual([
      "done",
      "errored",
      "done",
    ]);
    const [, cut] = resultsBelong(one.bodies[1]);
    expect(cut.content).toMatch(/cut off|incomplete/i);
  });
});

describe("the calls run", () => {
  it("reads together, not more than six at a time, and go on once", async () => {
    let open = 0;
    let most = 0;
    world.delay = async () => {
      most = Math.max(most, ++open);
      await later(40);
      open--;
    };
    const one = start("together");
    const asked = await one.say(QUESTION, [files.map(read), "Done."]);
    expect(most).toBe(6);
    expect(asked).toBe(2);
  });

  it("results that come in another order are in the order of the calls", async () => {
    world.delay = (_n, a) => later(a.filepath === file("one") ? 120 : 5);
    const one = start("order");
    await one.say(TASK, [[read("one"), read("two"), read("three")], "Done."]);
    expect(at("end", "read_file", file("one"))).toBe(5); // the last one
    resultsBelong(one.bodies[1]).forEach((m, i) =>
      expect(m.content).toContain(`${files[i]} as it was`),
    );
  });

  it("one that fails takes nothing from the others", async () => {
    const one = start("one-fails");
    await one.say(TASK, [
      [read("one"), ["read_file", { filepath: "src/none.ts" }], read("two")],
      "Done.",
    ]);
    const [a, b, c] = resultsBelong(one.bodies[1]);
    expect(a.content).toContain("one as it was");
    expect(b.content).toMatch(/failed|not found|does not exist/i);
    expect(c.content).toContain("two as it was");
    expect(calls(one).map((x) => x.status)).toEqual([
      "done",
      "errored",
      "done",
    ]);
  });

  it("a read after an edit of the same file sees the edit; the others do not wait", async () => {
    const one = start("read-after-edit");
    await one.say(TASK, [
      [read("one")],
      [edit("one", "one as it was", "new"), read("one"), read("two")],
      "Done.",
    ]);
    const [, again, other] = resultsBelong(one.bodies[2]);
    expect(again.content).toContain('"new"');
    expect(again.content).not.toContain("as it was");
    expect(other.content).toContain("two as it was");
  });

  it("two edits of one file are both in it", async () => {
    fs.writeFileSync(
      path.join(repo, file("one")),
      "const a = 1;\nconst b = 2;\n",
    );
    const one = start("same-file");
    await one.say(TASK, [
      [read("one")],
      [
        edit("one", "const a = 1;", "const a = 10;"),
        edit("one", "const b = 2;", "const b = 20;"),
      ],
      "Done.",
    ]);
    expect(onDisk("one")).toBe("const a = 10;\nconst b = 20;\n");
  });

  it("tests wait for the edits before them", async () => {
    world.delay = (n) => (n === "create_new_file" ? later(100) : undefined);
    const one = start("test-after-edit");
    await one.say(
      "Create an e2e test src/new.e2e-spec.ts for src/one.ts and run it.",
      [
        [read("one")],
        [
          create("src/new.e2e-spec.ts"),
          ["run_tests", { files: ["src/new.e2e-spec.ts"] }],
        ],
        "It passes.",
      ],
    );
    expect(at("end", "create_new_file")).toBeGreaterThan(-1);
    expect(at("start", "run_tests")).toBeGreaterThan(
      at("end", "create_new_file"),
    );
    expect(completion(one.ledger()).open).toEqual([]);
  });

  it("tests do not run when the edit before them did not happen", async () => {
    world.acceptEdits = false;
    const one = start("test-without-edit");
    await one.say(`Create an e2e test in ${SPEC} and run the tests.`, [
      [["read_file", { filepath: SPEC }]],
      [
        [
          "multi_edit",
          {
            filepath: SPEC,
            edits: [{ old_string: "case 7'", new_string: "case seven'" }],
          },
        ],
        ["run_tests", { files: [SPEC] }],
      ],
      "Stopped.",
    ]);
    expect(world.executed.map(([n]) => n)).not.toContain("run_tests");
    expect(
      calls(one).find((c) => c.toolCall.function.name === "run_tests")!
        .output?.[0].content,
    ).toContain(`Not run: the edit of ${SPEC} before it`);
  });

  it("a plan entry in the same step is judged after the edit", async () => {
    const plan = ["Change one", "Change two"];
    const one = start("plan");
    await one.say(TASK, [
      [
        read("one"),
        [
          "update_plan",
          { objective: "o", steps: plan.map((text) => ({ text })) },
        ],
      ],
      [
        edit("one", "one as it was", "new"),
        ["update_plan", { set: [{ step: 1, status: "done" }] }],
      ],
      "Stopped.",
      "Stopped.",
      "Stopped.",
    ]);
    expect(one.outputs().join("\n")).not.toContain("not complete");
    expect(calls(one).filter((c) => c.status === "errored")).toEqual([]);
  });
});

/** Same numbers for the same seed. */
const random = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 2 ** 32;
};

describe("any mix of calls", () => {
  it("ends as if they had run one after the other, each with one result of its own", async () => {
    const seeds = Number(process.env.MIX_CASES ?? 6);
    for (let seed = 1; seed <= seeds; seed++) {
      reset();
      const r = random(seed);
      const pick = <T>(of: T[]) => of[Math.floor(r() * of.length)];
      const names = files.slice(0, 3);
      const text = Object.fromEntries(
        names.map((n) => [
          n,
          Array.from({ length: 6 }, (_, i) => `export const ${n}${i} = 0;\n`),
        ]),
      );
      for (const n of names)
        fs.writeFileSync(path.join(repo, file(n)), text[n].join(""));
      const plan: { call: Call }[] = [];
      const used = new Set<string>();
      for (let i = 0; i < 3 + Math.floor(r() * 6); i++) {
        const n = pick(names);
        const line = Math.floor(r() * 6);
        const kind = pick(["read", "edit", "edit", "missing"]);
        if (kind === "read") {
          plan.push({ call: read(n) });
        } else if (kind === "missing") {
          plan.push({
            call: ["read_file", { filepath: `src/none${i}.ts` }],
          });
        } else if (!used.has(`${n}${line}`)) {
          used.add(`${n}${line}`);
          plan.push({
            call: edit(n, `${n}${line} = 0;`, `${n}${line} = ${i + 1};`),
          });
          text[n][line] = `export const ${n}${line} = ${i + 1};\n`;
        }
      }
      world.delay = () => later(r() * 12);
      const one = start(`mix-${seed}`);
      await one.say(TASK, [
        names.map(read),
        plan.map((p) => p.call),
        "Done.",
        "Done.",
        "Done.",
      ]);
      // an edit goes on by itself after the diff was accepted
      await vi.waitFor(
        () =>
          expect(calls(one).map((c) => c.status)).not.toEqual(
            expect.arrayContaining(["calling"]),
          ),
        15_000,
      );
      const what = `seed ${seed}: ${JSON.stringify(plan.map((p) => p.call))}`;
      for (const n of names) expect(onDisk(n), what).toBe(text[n].join(""));
      const mine = calls(one).slice(names.length, names.length + plan.length);
      expect(mine, what).toHaveLength(plan.length);
      mine.forEach((c, i) => {
        expect(["done", "errored"], what).toContain(c.status);
        expect(c.toolCall.function.name, what).toBe(plan[i].call[0]);
      });
      const report = toolHealth.report(one.session().id);
      expect(report.counts.requested, what).toBe(names.length + plan.length);
      for (const c of report.calls)
        expect(["asked", "running"], what).not.toContain(c.status);
    }
  }, 600_000);
});

describe("what became of the calls is counted", () => {
  it("run, failed, refused, together; without arguments or output", async () => {
    world.delay = () => later(20);
    const one = start("counted");
    await one.say(TASK, [
      [read("one"), read("two"), ["read_file", { filepath: "src/SECRET.ts" }]],
      [
        ["no_such_tool", { q: "SECRET" }],
        ["read_file", {}],
      ],
      "Done.",
      "Done.",
      "Done.",
    ]);
    const { counts, calls: records } = toolHealth.report(one.session().id);
    expect(records.map((c) => [c.tool, c.status, c.category])).toEqual([
      ["read_file", "done", undefined],
      ["read_file", "done", undefined],
      ["read_file", "failed", "missing"],
      ["(not offered)", "refused", "not-offered"],
      ["read_file", "refused", "invalid-arguments"],
    ]);
    expect(counts).toMatchObject({
      requested: 5,
      validated: 3,
      executed: 3,
      failed: 1,
      refused: 2,
      readsTogether: 2,
    });
    expect(JSON.stringify(toolHealth.report(one.session().id))).not.toMatch(
      /SECRET|src\//,
    );
  });

  it("stopped while it ran, and asked for twice", async () => {
    let running = () => {};
    const started = new Promise<void>((r) => (running = r));
    world.delay = async () => {
      running();
      await later(150);
    };
    const one = start("stopped");
    const said = one.say(QUESTION, [[read("one")], "Done."]);
    await started;
    const [call] = calls(one);
    await one.store.dispatch(
      callToolById({ toolCallId: call.toolCallId }) as any,
    );
    await one.store.dispatch(cancelStream() as any);
    await said;
    await later(200);
    const { counts, calls: records } = toolHealth.report(one.session().id);
    expect(counts).toMatchObject({
      requested: 1,
      executed: 1,
      cancelled: 1,
      duplicatesPrevented: 1,
    });
    expect(records[0]).toMatchObject({
      status: "cancelled",
      category: "cancelled",
    });
  });
});

describe("tools that only the chat can run", () => {
  it("insert_lines puts lines where it says", async () => {
    fs.writeFileSync(path.join(repo, file("one")), "a\r\nb\r\n");
    const one = start("insert");
    await one.say(TASK, [
      [read("one")],
      [
        [
          "insert_lines",
          { filepath: file("one"), afterLine: 1, newText: "x\ny" },
        ],
      ],
      "Done.",
      "Done.",
    ]);
    expect(onDisk("one")).toBe("a\r\nx\r\ny\r\nb\r\n");
  });

  it("ask_user waits for the answer, which goes to the model once", async () => {
    const one = start("asks");
    const said = one.say(TASK, [
      [
        [
          "ask_user",
          { questions: [{ question: "Which one?", options: ["A", "B"] }] },
        ],
      ],
      "Then B.",
      "Done.",
    ]);
    await vi.waitFor(() => expect(calls(one)[0]?.status).toBe("calling"), 9000);
    await later(100);
    expect(one.bodies).toHaveLength(1);
    const answer = () =>
      one.store.dispatch(
        answerAgentQuestion({
          toolCallId: calls(one)[0].toolCallId,
          answers: ["B"],
        }) as any,
      );
    await Promise.all([answer(), answer()]);
    await said;
    expect(calls(one)[0].status).toBe("done");
    const [result] = resultsBelong(one.bodies[1]);
    expect(result.content).toMatch(/Which one\?[\s\S]*B/);
  });
});

describe("the messenger fails, not the tool", () => {
  it("the call ends as failed, its neighbours keep their results, and the model goes on", async () => {
    world.delay = async (_n, a) => {
      if (a.filepath === file("two")) throw new Error("core went away");
    };
    const one = start("gone");
    await one
      .say(QUESTION, [[read("one"), read("two"), read("three")], "Done."])
      .catch(() => {});
    expect(calls(one).map((c) => c.status)).toEqual([
      "done",
      "errored",
      "done",
    ]);
    expect(one.bodies).toHaveLength(2);
    expect(resultsBelong(one.bodies[1])[1].content).toContain("core went away");
  });
});

describe("Stop and approvals", () => {
  it("Stop while three run: what comes later changes nothing, and nothing goes on", async () => {
    world.delay = () => later(150);
    const one = start("stop");
    const going = one.say(TASK, [
      [read("one"), read("two"), read("three")],
      "never",
    ]);
    while (world.timeline.length < 3) await later(5);
    await one.store.dispatch(cancelStream() as any);
    await going;
    await later(250);
    expect(one.bodies).toHaveLength(1);
    expect(calls(one).map((c) => c.status)).toEqual([
      "canceled",
      "canceled",
      "canceled",
    ]);
    expect(calls(one).every((c) => !c.output?.length)).toBe(true);
    expect(one.session().isStreaming).toBe(false);
  });

  it("Stop when one has ended: it stays, the others end", async () => {
    world.delay = (_n, a) => later(a.filepath === file("one") ? 5 : 300);
    const one = start("stop-partly");
    const going = one.say(TASK, [[read("one"), read("two")], "never"]);
    while (at("end", "read_file", file("one")) < 0) await later(5);
    await later(60);
    await one.store.dispatch(cancelStream() as any);
    await going;
    await later(350);
    expect(calls(one).map((c) => c.status)).toEqual(["done", "canceled"]);
    expect(one.bodies).toHaveLength(1);
    // the conversation can go on
    await one.say("go on", ["Yes."]);
    const last = one.bodies.at(-1)!;
    const asked = last.messages.flatMap((m) => m.tool_calls ?? []);
    const answered = last.messages.filter((m) => m.role === "tool");
    expect(answered.map((m) => m.tool_call_id)).toEqual(asked.map((c) => c.id));
  });

  it("a call that needs approval waits for it; the reads of its step do not", async () => {
    world.policies = { run_terminal_command: "allowedWithPermission" };
    const one = start("approval");
    await one.say(TASK, [
      [read("one"), ["run_terminal_command", { command: "echo hello" }]],
      "Done.",
    ]);
    expect(calls(one).map((c) => c.status)).toEqual(["done", "generated"]);
    expect(one.bodies).toHaveLength(1);
    // no request of any kind while the user thinks about it: a server with one place would forget
    // the conversation
    await one.store.dispatch(
      saveCurrentSession({ openNewSession: false, generateTitle: true }) as any,
    );
    expect(one.bodies).toHaveLength(1);
    await one.store.dispatch(
      callToolById({ toolCallId: calls(one)[1].toolCallId }) as any,
    );
    expect(one.bodies).toHaveLength(2);
    resultsBelong(one.bodies[1]);
  });

  it("an edit that is allowed runs, though the test run after it needs a yes; what comes behind waits", async () => {
    world.policies = { run_tests: "allowedWithPermission" };
    const one = start("edit-then-ask");
    await one.say(`${TASK} Then run the tests.`, [
      [read("one"), read("two")],
      [
        edit("one", "one as it was", "new"),
        ["run_tests", { files: [SPEC] }],
        read("three"),
        edit("two", "two as it was", "new"),
      ],
      "Done.",
    ]);
    // the edit is decided in the editor, outside of the step
    await vi.waitFor(() =>
      expect(
        calls(one)
          .slice(2)
          .map((c) => c.status),
      ).toEqual(["done", "generated", "done", "generated"]),
    );
    expect(onDisk("one")).toContain('"new"');
    expect(onDisk("two")).not.toContain('"new"');
    // nothing goes on before the user has decided about the rest
    expect(one.bodies).toHaveLength(2);
    for (const c of calls(one).filter((x) => x.status === "generated"))
      await one.store.dispatch(
        callToolById({ toolCallId: c.toolCallId }) as any,
      );
    await vi.waitFor(() => expect(one.bodies).toHaveLength(3));
    resultsBelong(one.bodies[2]);
    expect(onDisk("two")).toContain('"new"');
    expect(at("end", "run_tests")).toBeGreaterThan(-1);
  });
});
