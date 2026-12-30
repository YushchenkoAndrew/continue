import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "result-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import { rawTestOutput } from "core/tools/implementations/verification";
import { Call, createReplay } from "../../util/test/replayHarness";
import { cancelStream } from "./cancelStream";

/** From the process to the conversation: the model gets the short form, the chat the whole result. */
const { repo, world, start, reset } = createReplay(tmp);
const RUN: Call = ["run_tests", {}];
const script = (body: string) => {
  fs.writeFileSync(
    path.join(repo, "package.json"),
    JSON.stringify({ scripts: { test: "node run.js jest" } }),
  );
  fs.writeFileSync(path.join(repo, "run.js"), body);
};
const results = (one: ReturnType<typeof start>) =>
  one
    .session()
    .history.flatMap((h) => h.toolCallStates ?? [])
    .map((c) => ({ call: c, result: c.output?.[0]?.testResult }));
const FAILS = `
for (let i = 0; i < 3000; i++) console.log("NOISE_OF_THE_TEST line " + i);
console.error(\`FAIL src/a.test.js
  ● orders › keeps the reason

    expect(received).toBe(expected)

    Expected: "damaged"
    Received: undefined

      at Object.toBe (src/a.test.js:7:3)

Test Suites: 1 failed, 1 total
Tests:       1 failed, 4 passed, 5 total\`);
process.exitCode = 1;`;

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "replay");
  reset();
  world.realTests = true;
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

it("the outcome reaches the chat in full, the model in short, and the log neither", async () => {
  script(FAILS);
  const one = start("fails");
  const requests = await one.say("Run the tests", [[RUN], "One failed."]);
  expect(requests).toBe(2); // nothing was asked for to show it
  const [{ call, result }] = results(one);
  expect(call.status).toBe("done");
  expect(result).toMatchObject({
    status: "failed",
    exitCode: 1,
    counts: { total: 5, failed: 1, passed: 4 },
    failures: [{ name: "keeps the reason", suites: ["orders"] }],
  });
  expect(rawTestOutput(result!.logId!)).toContain("NOISE_OF_THE_TEST line 5");
  const sent = JSON.stringify(one.bodies.at(-1)!.messages);
  expect(sent).toContain("Tests: 1 failed, 4 passed, 5 total");
  expect(sent).toContain("Received: undefined");
  expect(sent).not.toContain("NOISE_OF_THE_TEST");
  expect(sent).not.toContain("completeness");
  // the task knows the tests, not only the files
  expect(one.ledger().verifications.at(-1)).toMatchObject({
    passed: false,
    summary:
      "Tests: 1 failed, 4 passed, 5 total; first failure: orders › keeps the reason",
  });
}, 30_000);

it("a second run has a result of its own", async () => {
  script(FAILS);
  const one = start("twice");
  world.delay = () => {
    if (world.executed.length > 1)
      script(
        "console.error('Test Suites: 1 passed, 1 total\\nTests:       5 passed, 5 total');",
      );
  };
  await one.say("Run the tests", [
    [RUN],
    [["read_file", { filepath: "run.js" }]],
    "Failed.",
  ]);
  await one.say("Run the tests again, I changed something", [[RUN], "Fine."]);
  const all = results(one).filter((r) => r.result);
  expect(all.map((r) => r.result!.status)).toEqual(["failed", "passed"]);
  expect(all[0].result!.logId).not.toBe(all[1].result!.logId);
}, 30_000);

it("stopped: the process ends, the call shows it, and nothing comes after", async () => {
  script("console.log('begins'); setInterval(() => {}, 1000);");
  const one = start("stop");
  const said = one.say("Run the tests", [[RUN], "Never sent."]);
  await vi.waitFor(
    () =>
      expect(results(one)[0]?.result).toMatchObject({
        status: "running",
        stdout: expect.stringContaining("begins"),
      }),
    { timeout: 10_000 },
  );
  await one.store.dispatch(cancelStream() as any);
  await said;
  await new Promise((r) => setTimeout(r, 700));
  expect(one.bodies).toHaveLength(1);
  const [{ call }] = results(one);
  expect(call.status).toBe("canceled");
}, 30_000);
