import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "approve-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import type { ShownCommand } from "core/tools/approval/plan";
import { planOf, reasonFor } from "../../util/executionPlan";
import { Call, createReplay } from "../../util/test/replayHarness";
import { newSession } from "../slices/sessionSlice";
import { callToolById } from "./callToolById";
import { cancelStream } from "./cancelStream";
import { cancelToolCallThunk } from "./cancelToolCall";

/**
 * From the model asking for a test run to the process: the request, the check, the plan, the
 * approval and the run are the real ones. What the model asks for is written here.
 */
const { repo, world, start, reset } = createReplay(tmp);
const SPEC = "src/a.e2e-spec.ts";
const RUN: Call = ["run_tests", { files: [SPEC], name: "keeps it" }];
const log = path.join(repo, "ran.txt");

/** A test script that writes down what it was started with, and prints what Jest would. */
const script = (extra = "", body = "") => {
  fs.writeFileSync(
    path.join(repo, "package.json"),
    JSON.stringify({
      name: "shop",
      devDependencies: { jest: "29" },
      scripts: { "test:e2e": `node jest ${extra}`.trim() },
    }),
  );
  fs.writeFileSync(path.join(repo, "package-lock.json"), "{}");
  fs.writeFileSync(
    path.join(repo, "jest.js"),
    `require("fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");
${body || `console.error("Test Suites: 1 passed, 1 total\\nTests:       5 passed, 5 total");`}`,
  );
};
const ran = () =>
  fs.existsSync(log)
    ? fs
        .readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
    : [];

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "replay");
  reset();
  world.realTests = true;
  world.policies = { run_tests: "allowedWithPermission" };
  fs.rmSync(log, { force: true });
  script();
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const callOf = (one: ReturnType<typeof start>, n = -1) =>
  one
    .session()
    .history.flatMap((h) => h.toolCallStates ?? [])
    .at(n)!;
/** What the button of the card does. */
const approve = (one: ReturnType<typeof start>, plan = planOf(callOf(one))) =>
  one.store.dispatch(
    callToolById({
      toolCallId: callOf(one).toolCallId,
      planId: plan?.id,
    }) as any,
  );
const waiting = async (id: string) => {
  const one = start(id);
  await one.say("Run the tests of a", [[RUN], "They pass."]);
  expect(callOf(one).status).toBe("generated");
  return one;
};

it("waits with the command it will run, runs that one, and shows the result", async () => {
  const one = await waiting("approve");
  const plan = planOf(callOf(one))!;
  expect(plan.shown).toMatchObject({
    command: `npm run test:e2e -- ${SPEC} -t "keeps it"`,
    runner: "Jest",
    scope: "One e2e test file, only tests that match the filter",
    filter: "keeps it",
  });
  expect(ran()).toEqual([]);
  // no request while it waits, also not for the reason that is shown
  expect(reasonFor(one.session().history, callOf(one), "tests").from).toBe(
    "none",
  );
  expect(one.bodies).toHaveLength(1);

  await approve(one);
  expect(ran()).toEqual([[SPEC, "-t", "keeps it"]]);
  expect(callOf(one).status).toBe("done");
  expect(callOf(one).output![0].testResult).toMatchObject({
    status: "passed",
    command: (plan.shown as ShownCommand).command,
    counts: { passed: 5 },
  });
  expect(one.bodies).toHaveLength(2);
}, 30_000);

it("approving twice runs once", async () => {
  const one = await waiting("twice");
  await Promise.all([approve(one), approve(one)]);
  await approve(one);
  expect(ran()).toHaveLength(1);
  expect(one.bodies).toHaveLength(2);
}, 30_000);

it("rejected: nothing runs, also not when the approval comes after it", async () => {
  const one = await waiting("reject");
  const plan = planOf(callOf(one));
  await one.store.dispatch(
    cancelToolCallThunk({ toolCallId: callOf(one).toolCallId }) as any,
  );
  await approve(one, plan);
  expect(callOf(one).status).toBe("canceled");
  expect(ran()).toEqual([]);
}, 30_000);

it("the script changed while the user was looking: a new preview, and a yes to the old one does nothing", async () => {
  const one = await waiting("changed");
  const old = planOf(callOf(one))!;
  script("--wipe");
  await approve(one);
  expect(ran()).toEqual([]);
  expect(callOf(one).status).toBe("generated");
  expect(callOf(one).processedArgs!.planChanged).toBe(true);
  const now = planOf(callOf(one))!;
  expect(now.id).not.toBe(old.id);
  expect((now.shown as ShownCommand).scripts![0].text).toContain("--wipe");
  expect(one.bodies).toHaveLength(1); // the model does not hear of it
  await approve(one, old);
  expect(ran()).toEqual([]);
  await approve(one);
  expect(ran()).toEqual([["--wipe", SPEC, "-t", "keeps it"]]);
  expect(callOf(one).status).toBe("done");
}, 30_000);

it("the chat was left or the turn was stopped: an approval from before runs nothing", async () => {
  const one = await waiting("left");
  const { toolCallId } = callOf(one);
  const plan = planOf(callOf(one));
  await one.store.dispatch(cancelStream() as any);
  await one.store.dispatch(
    callToolById({ toolCallId, planId: plan!.id }) as any,
  );
  one.store.dispatch(newSession());
  await one.store.dispatch(
    callToolById({ toolCallId, planId: plan!.id }) as any,
  );
  expect(ran()).toEqual([]);
}, 30_000);

it("Stop ends a run that was approved", async () => {
  script("", "console.log('begins'); setInterval(() => {}, 1000);");
  const one = await waiting("stop");
  const running = approve(one);
  await vi.waitFor(() => expect(ran()).toHaveLength(1), 10_000);
  await one.store.dispatch(cancelStream() as any);
  await running;
  expect(callOf(one).status).toBe("canceled");
  expect(one.bodies).toHaveLength(1);
}, 30_000);

it("a run that cannot start, or that nobody asked for, does not bother the user", async () => {
  const one = start("cannot");
  await one.say("Run the tests", [
    [["run_tests", { files: ["../other/a.spec.ts"] }]],
    "That is not possible.",
  ]);
  expect(callOf(one).status).toBe("errored");
  const two = start("not-asked");
  await two.say("Change the title of the page", [[RUN], "Done."]);
  expect(callOf(two).status).toBe("errored");
  expect(callOf(two).output![0].content).toContain("Not run");
  expect(ran()).toEqual([]);
}, 30_000);

it("the reason is what the agent said, or the step of its plan, never made up", async () => {
  const one = await waiting("reason");
  const { history } = one.session();
  const call = callOf(one);
  const at = history.findIndex((h) => h.toolCallStates?.length);
  const said = (content: string) =>
    reasonFor(
      history.map((h, i) =>
        i === at ? { ...h, message: { ...h.message, content } as any } : h,
      ),
      call,
      "tests",
    );
  expect(said("I wrote the test.\n\nNow I run it.")).toEqual({
    text: "Now I run it.",
    from: "words",
  });
  expect(said("```ts\ncode\n```").from).toBe("none");
  expect(said("x ".repeat(400)).text.length).toBeLessThanOrEqual(240);
  const planned = [
    ...history.slice(0, at),
    {
      message: { role: "assistant", content: "" },
      contextItems: [],
      toolCallStates: [
        {
          toolCallId: "p",
          status: "done",
          toolCall: {
            id: "p",
            type: "function",
            function: { name: "update_plan", arguments: "{}" },
          },
          output: [
            {
              name: "Plan",
              description: "",
              content:
                "Progress: 1/2\n[x] 1. Write the test\n[~] 2. Run the new test",
            },
          ],
        },
      ],
    },
    ...history.slice(at),
  ] as any;
  expect(reasonFor(planned, call, "tests")).toEqual({
    text: "Run the new test",
    from: "plan",
  });
  // a step that was put back, because nothing showed it, is not what the run is for
  const two = JSON.parse(
    JSON.stringify(planned).replace(
      "Progress: ",
      "[~] 1. Read how the tests are written\\nProgress: ",
    ),
  );
  expect(reasonFor(two, call, "tests").text).toBe("Run the new test");
}, 30_000);

it("the reason of the call is shown, and is not a part of what is asked for", async () => {
  const one = start("purpose");
  const purpose = "Check the new field";
  const run = (more: object): Call => [
    "run_tests",
    { ...(RUN[1] as object), ...more },
  ];
  await one.say("Run the tests of a", [[run({ purpose })], "They pass."]);
  const call = callOf(one);
  expect(call.purpose).toBe(purpose);
  expect(call.parsedArgs).toEqual(RUN[1]);
  expect(reasonFor(one.session().history, call, "tests")).toEqual({
    text: purpose,
    from: "call",
  });
  await approve(one);
  expect(ran()).toEqual([[SPEC, "-t", "keeps it"]]);
}, 30_000);

const CREATE: Call = [
  "create_new_file",
  { filepath: "src/new/helper.ts", contents: "export const a = 1;\n" },
];
const helper = path.join(repo, "src/new/helper.ts");
const newFile = async (id: string) => {
  world.policies = { create_new_file: "allowedWithPermission" };
  const one = start(id);
  await one.say("Add a helper", [[CREATE], "Added."]);
  expect(planOf(callOf(one))).toMatchObject({
    kind: "create",
    shown: { path: "src/new/helper.ts", lines: 1 },
  });
  expect(fs.existsSync(helper)).toBe(false);
  return one;
};

it("a new file is written with the yes, not before, and once", async () => {
  const one = await newFile("create");
  await Promise.all([approve(one), approve(one)]);
  expect(fs.readFileSync(helper, "utf8")).toBe("export const a = 1;\n");
  expect(callOf(one).status).toBe("done");
}, 30_000);

it("a file that appeared there in the meantime is not replaced", async () => {
  const one = await newFile("create-late");
  fs.mkdirSync(path.dirname(helper), { recursive: true });
  fs.writeFileSync(helper, "mine");
  await approve(one);
  expect(fs.readFileSync(helper, "utf8")).toBe("mine");
  expect(callOf(one).status).toBe("errored");
  expect(callOf(one).output![0].content).toContain("already exists");
}, 30_000);

it("a commit is asked for with its files, and again when others were staged since", async () => {
  world.policies = { run_terminal_command: "allowedWithPermission" };
  const git = (...a: string[]) =>
    execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@x", ...a], {
      cwd: repo,
      encoding: "utf8",
    });
  fs.writeFileSync(path.join(repo, "one.ts"), "1\n");
  git("add", "one.ts");
  const one = start("commit");
  await one.say("Commit it", [
    [
      [
        "run_terminal_command",
        { command: "git -c x.y=1 log -1 >/dev/null; true" },
      ],
    ],
    "Done.",
  ]);
  await one.store.dispatch(
    cancelToolCallThunk({ toolCallId: callOf(one).toolCallId }) as any,
  );
  const two = start("commit-2");
  await two.say("Commit it", [
    [
      [
        "run_terminal_command",
        { command: 'git commit --author "a <a@x>" -m "Add one"' },
      ],
    ],
    "Done.",
  ]);
  const plan = planOf(callOf(two))!;
  expect(plan).toMatchObject({
    kind: "git",
    shown: {
      git: {
        actions: ["Create commit"],
        message: "Add one",
        files: [{ path: "one.ts", op: "new" }],
      },
    },
  });
  fs.writeFileSync(path.join(repo, "secret.ts"), "2\n");
  git("add", "secret.ts");
  const before = git("rev-parse", "HEAD");
  await approve(two);
  expect(git("rev-parse", "HEAD")).toBe(before);
  expect(callOf(two).processedArgs!.planChanged).toBe(true);
  expect(JSON.stringify(planOf(callOf(two))!.shown)).toContain("secret.ts");
}, 30_000);
