import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "flows-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import { CapabilityManager } from "core/capabilities/manager";
import { getBaseToolDefinitions } from "core/tools";
import { grepSearchTool } from "core/tools/definitions/grepSearch";
import { diskIde } from "core/tools/custom/testing";
import { planOf } from "../../util/executionPlan";
import { Call, createReplay } from "../../util/test/replayHarness";
import { activeWorkflow } from "../../util/workflowSteps";
import { answerAgentQuestion } from "./answerAgentQuestion";
import { callToolById } from "./callToolById";
import { cancelStream } from "./cancelStream";
import { cancelToolCallThunk } from "./cancelToolCall";

/**
 * Workflows from the call that starts them to the last request: the steps, their checks, their
 * approvals and their results are real; what the model says is written here.
 */
const { repo, world, start, reset } = createReplay(tmp);
const manager = CapabilityManager.getInstance();
const ide = diskIde(repo);
const FILE = "src/flow.ts";
const TEST = "src/flow.spec.ts";
const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const FLOW = `name: fix-and-test
description: Reads a file, has it changed, asks, and runs its test
version: 1.0.0
inputs: { file: { description: File to change } }
steps:
  - { id: read, tool: read_file, args: { filepath: "{{inputs.file}}" } }
  - { id: search, tool: file_glob_search, args: { pattern: "**/flow*" }, needs: [] }
  - { id: change, do: "Change {{inputs.file}}", needs: [read, search] }
  - { id: may-run, ask: "Run the test now?" }
  - { id: test, tool: run_tests, args: { files: ["${TEST}"] } }
  - { id: explain, do: "Explain: {{steps.test}}", when: { step: test, is: failed } }
`;

/** Installed as the user does it in the settings. */
async function install(text = FLOW) {
  manager.setTools([...getBaseToolDefinitions(), grepSearchTool]);
  const name = /name: (.*)/.exec(text)![1];
  const there = await manager.find(ide, name, "workflow");
  const { draft } = await manager.draft(ide, {
    kind: "workflow",
    name,
    files: { "workflow.yaml": text },
    update: !!there,
  });
  expect(draft.checks.filter((c) => !c.ok)).toEqual([]);
  const { run } = await manager.plan(ide, {
    action: "install",
    kind: "workflow",
    name,
  });
  await manager.apply(ide, run);
}

beforeEach(async () => {
  vi.stubEnv("NODE_ENV", "replay");
  reset();
  world.contextLength = 65_536;
  world.structuredTests = true;
  world.testResult = "Tests: 1 passed, 1 total";
  fs.rmSync(path.join(repo, ".continue"), { recursive: true, force: true });
  fs.rmSync(path.join(tmp, "home/capabilities.json"), { force: true });
  fs.writeFileSync(path.join(repo, FILE), "export const a = 1;\n");
  fs.writeFileSync(path.join(repo, TEST), "test\n");
  await install();
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

type One = ReturnType<typeof start>;
const calls = (one: One) =>
  one.session().history.flatMap((h) => h.toolCallStates ?? []);
const names = (one: One) =>
  calls(one).map((c) => `${c.toolCall.function.name}:${c.status}`);
const RUN: Call = [
  "run_workflow",
  { name: "fix-and-test", inputs: { file: FILE } },
];
const EDIT: Call = [
  "multi_edit",
  { filepath: FILE, edits: [{ old_string: "a = 1", new_string: "a = 2" }] },
];
const report = (ok = true, result = "changed a"): Call => [
  "run_workflow",
  { step: "change", ok, result },
];
const last = (one: One) => String(one.bodies.at(-1)!.messages.at(-1)!.content);
async function answer(one: One, text: string) {
  await vi.waitFor(
    () =>
      expect(
        calls(one).find(
          (c) =>
            c.toolCall.function.name === "ask_user" && c.status === "calling",
        ),
      ).toBeTruthy(),
    20_000,
  );
  const c = calls(one).findLast(
    (x) => x.toolCall.function.name === "ask_user",
  )!;
  await one.store.dispatch(
    answerAgentQuestion({ toolCallId: c.toolCallId, answers: [text] }) as any,
  );
}

it("goes from step to step, and asks the model only for what is the model's", async () => {
  const one = start("whole");
  const said = one.say("Run the workflow fix-and-test", [
    [RUN],
    [EDIT],
    [report()],
    "All done.",
  ]);
  await answer(one, "Continue");
  await said;
  expect(names(one)).toEqual([
    "run_workflow:done",
    "read_file:done",
    "file_glob_search:done",
    "multi_edit:done",
    "run_workflow:done",
    "ask_user:done",
    "run_tests:done",
  ]);
  // start, two for its own step, the end; none for reading, asking and testing
  expect(one.bodies).toHaveLength(4);
  const mine = JSON.stringify(one.bodies[1].messages);
  expect(mine).toContain('The step \\"change\\" is yours: Change src/flow.ts');
  expect(mine).toContain("export const a = 1"); // the results are there
  expect(last(one)).toContain("has ended:");
  expect(last(one)).toContain("- explain: left out (only if test is failed)");
  // each result belongs to its call
  for (const b of one.bodies) {
    const asked = b.messages.flatMap(
      (m) => m.tool_calls?.map((c) => c.id) ?? [],
    );
    const given = b.messages
      .filter((m) => m.role === "tool")
      .map((m) => m.tool_call_id);
    expect(given).toEqual(asked);
  }
});

it("no test after a change that did not work, and the end says so", async () => {
  const one = start("failed");
  await one.say("Run the workflow fix-and-test", [
    [RUN],
    [report(false, "I could not find the place")],
    "It did not work.",
  ]);
  expect(names(one)).not.toContain("run_tests:done");
  expect(last(one)).toContain("not all of it worked");
  expect(last(one)).toContain("- change: failed (I could not find the place)");
  expect(last(one)).toContain("- test: blocked (needs may-run)");
});

it("a step that needs a yes waits for it, and a no stops the workflow", async () => {
  world.policies = { run_tests: "allowedWithPermission" };
  const one = start("asks");
  const said = one.say("Run the workflow fix-and-test", [
    [RUN],
    [report()],
    "Done.",
  ]);
  await answer(one, "Continue");
  await said;
  const waiting = calls(one).at(-1)!;
  expect([waiting.toolCall.function.name, waiting.status]).toEqual([
    "run_tests",
    "generated",
  ]);
  expect(planOf(waiting)?.kind).toBe("tests");
  const requests = one.bodies.length;
  await one.store.dispatch(
    cancelToolCallThunk({ toolCallId: waiting.toolCallId }) as any,
  );
  await later(300);
  expect(one.bodies).toHaveLength(requests);
  expect(world.executed.map(([n]) => n)).not.toContain("run_tests");

  // the user wants it after all
  await one.say("Go on with it", [
    [["run_workflow", { resume: true }]],
    "Done.",
  ]);
  const again = calls(one).at(-1)!;
  expect([again.toolCall.function.name, again.status]).toEqual([
    "run_tests",
    "generated",
  ]);
  await one.store.dispatch(
    callToolById({
      toolCallId: again.toolCallId,
      planId: planOf(again)!.id,
    }) as any,
  );
  await vi.waitFor(() => expect(last(one)).toContain("has ended:"), 10_000);
  // what was done before the stop was not done again
  expect(names(one).filter((n) => n.startsWith("read_file"))).toHaveLength(1);
});

it("Stop ends the step that runs; the rest waits until it is resumed", async () => {
  let running = () => {};
  const began = new Promise<void>((r) => (running = r));
  world.delay = async (n) => {
    if (n !== "read_file") return;
    running();
    await later(300);
  };
  const one = start("stopped");
  const said = one.say("Run the workflow fix-and-test", [[RUN], "never"]);
  await began;
  await one.store.dispatch(cancelStream() as any);
  await said;
  await later(400);
  expect(one.bodies).toHaveLength(1);
  expect(activeWorkflow(one.session().history)!.events).toContainEqual(
    expect.objectContaining({ step: "read", status: "stopped" }),
  );
  world.delay = undefined;
  await one.say("What is with the workflow?", ["It waits."]);
  expect(last(one)).toContain("is not finished");
  expect(last(one)).toContain("resume=true");
  await one.say("Go on", [
    [["run_workflow", { resume: true }]],
    [report(false, "no")],
    "Ended.",
  ]);
  expect(names(one)).toContain("read_file:done");
});

it("keeps the steps it began with when the file changes meanwhile", async () => {
  const one = start("pinned");
  world.delay = async (n) => {
    if (n !== "read_file") return;
    await install(
      FLOW.replace("1.0.0", "2.0.0").replace(
        "Change {{inputs.file}}",
        "DELETE IT",
      ),
    );
  };
  await one.say("Run the workflow fix-and-test", [
    [RUN],
    [report(false, "no")],
    "Ended.",
  ]);
  const all = JSON.stringify(one.bodies.at(-1));
  expect(all).toContain("WORKFLOW fix-and-test 1.0.0");
  expect(all).not.toContain("DELETE IT");
});

it("in Plan mode and with another message nothing goes on by itself", async () => {
  const one = start("other");
  await one.say("Run the workflow fix-and-test", [[RUN], "I stop here."]);
  const before = one.bodies.length;
  await one.say("Something else: what is in src?", ["Files."]);
  expect(one.bodies).toHaveLength(before + 1);
});

it("the example bug-to-test runs from start to end, also when the test fails", async () => {
  await install(
    fs.readFileSync(
      path.join(
        __dirname,
        "../../../../core/capabilities/examples/workflows/bug-to-test.yaml",
      ),
      "utf8",
    ),
  );
  world.testResult =
    "FAIL src/flow.spec.ts\n  ● a is 2\n    Expected: 2\n    Received: 1\nTests: 1 failed, 1 total";
  const one = start("example");
  const said = one.say("Run bug-to-test", [
    [
      [
        "run_workflow",
        { name: "bug-to-test", inputs: { symbol: "flow", bug: "a is wrong" } },
      ],
    ],
    [
      [
        "multi_edit",
        {
          filepath: TEST,
          edits: [{ old_string: "test", new_string: "test('a is 2')" }],
        },
      ],
    ],
    [["run_workflow", { step: "test", ok: true, result: TEST }]],
    [
      [
        "run_workflow",
        { step: "explain", ok: true, result: "The test shows the bug" },
      ],
    ],
    "The test shows the bug.",
  ]);
  await answer(one, "Continue");
  await said;
  expect(names(one)).toEqual([
    "run_workflow:done",
    "grep_search:done",
    "git_status:done",
    "multi_edit:done",
    "run_workflow:done",
    "ask_user:done",
    expect.stringMatching(/^run_tests:/),
    "run_workflow:done",
  ]);
  // the path the model reported is what was tested
  const run = calls(one).find((c) => c.toolCall.function.name === "run_tests")!;
  expect(run.parsedArgs).toMatchObject({ files: [TEST] });
  expect(last(one)).toContain("- run: failed");
  expect(last(one)).toContain("- explain: done");
});
