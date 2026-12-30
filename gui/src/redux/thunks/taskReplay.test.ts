import { loadTask, unfinishedTasks } from "core/util/taskStore";
import { workspaceChanged } from "core/util/workspaceVersion";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "replay-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import { runtimeStopped } from "../../util/agentRuntime";
import { flushTasks, taskView } from "../../util/taskExecution";
import {
  Call,
  createReplay,
  NEW_SPEC,
  REQUEST,
  SERVICE,
  SPEC,
  Step,
} from "../../util/test/replayHarness";

/**
 * The reported failure, replayed: the model repeats itself the way it did, everything around it is
 * real (see replayHarness). What the model does is scripted, so this shows what the extension
 * makes of it, not what a particular model would do; for that see taskReplay.live.test.ts.
 */

const { repo, git, world, start, restart, reset } = createReplay(tmp);

const count = (name: string) =>
  world.executed.filter(([n]) => n === name).length;

beforeEach(reset);
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("the reported trace", () => {
  it("does not repeat finished investigation and reaches the edit and its verification", async () => {
    const one = start("one");
    await one.say(REQUEST, [
      [["git_log", { limit: 20 }]], // 1 history through the native tool
      [["run_terminal_command", { command: "git log --oneline -20" }]], // 2 again, in a shell
      [["git_log", { limit: "20", skip: 0 }]],
      [["grep_search", { query: "output" }]], // 3
      [["grep_search", { query: " Output" }]], // 4 the same search, other wording
      [["read_file", { filepath: SPEC, startLine: 1, endLine: 100 }]], // 5
      [["read_file", { filepath: `./${SPEC}`, startLine: 40, endLine: 120 }]], // 6
      [["read_symbol", { filepath: SPEC, symbol: "suite" }]], // 7, 8
      [["read_file", { filepath: SERVICE }]],
      [["grep_search", { query: "output" }]], // 9 what is already known
      "I found the bug: the details are stringified.",
      "The service calls String() on the id.",
    ]);

    // what ran is what was needed once
    expect(count("run_terminal_command")).toBe(0);
    expect(count("git_log")).toBe(1);
    expect(count("grep_search")).toBe(1);
    expect(
      world.executed.filter(([n]) => n === "read_file").map(([, a]) => a),
    ).toEqual([
      { filepath: SPEC, startLine: 1, endLine: 100 },
      // only the new part: the first read went to the end of the test it would have cut
      { filepath: `./${SPEC}`, startLine: 103, endLine: 120 },
      { filepath: SERVICE },
    ]);
    expect(one.outputs()[1]).toContain("You already asked for this: 1 commits");
    expect(one.outputs()[4]).toContain("collected already");
    expect(one.outputs()[7]).not.toContain("INCONCLUSIVE");
    expect(one.outputs()[7]).toContain("already returned above, unchanged");
    expect(one.outputs()[9]).toContain(
      "Take a different step now: Write the test now",
    );

    // saying that the bug was found does not finish the task
    expect(one.ledger().status).toBe("waiting");
    const id = one.ledger().id;

    // 10 the extension restarts, the user opens another conversation
    restart("one");
    world.executed = [];
    const two = start("two");
    await two.say("continue", [
      // 11, 12 it goes on from the location that was established
      [
        [
          "create_new_file",
          { filepath: NEW_SPEC, contents: "suite('details', () => {});\n" },
        ],
      ], // 13
      [["run_tests", { files: [NEW_SPEC] }]], // 14
      "Added the test. It fails, which reproduces the bug.",
    ]);
    expect(two.ledger().id).toBe(id);
    expect(two.requests[0]).toContain("returns the output as a string");
    expect(two.requests[0]).toContain(`read ${SPEC} lines 1-102, 103-120`);
    expect(two.requests[0]).toContain(`Write the test now, following ${SPEC}`);
    expect(world.executed.map(([n]) => n)).toEqual([
      // loaded by the extension for the resumed task; the model itself read nothing
      "read_file",
      "read_file",
      "create_new_file",
      "run_tests",
    ]);
    expect(fs.readFileSync(path.join(repo, NEW_SPEC), "utf8")).toContain(
      "suite",
    );

    const t = two.ledger();
    expect(t.status).toBe("completed");
    expect(t.sessions).toEqual(["one", "two"]);
    expect(t.changes).toMatchObject([{ files: [NEW_SPEC], state: "applied" }]);
    expect(t.verifications).toMatchObject([
      { passed: false, summary: "Tests: 1 failed, 1 total" },
    ]);
    expect(t.metrics.reused).toBeGreaterThanOrEqual(2);
    expect(t.metrics.prevented).toBeGreaterThanOrEqual(1);
    expect(unfinishedTasks(t.workspace)).toEqual([]);
  });
});

describe("evidence", () => {
  it("an edited file is read again, and searches run again after it", async () => {
    const one = start("one");
    await one.say(REQUEST, [
      [["read_file", { filepath: SERVICE }]],
      [["grep_search", { query: "output" }]],
      [
        [
          "create_new_file",
          { filepath: NEW_SPEC, contents: "// output format\n" },
        ],
      ],
      [["grep_search", { query: "output" }]],
      [["read_file", { filepath: SERVICE }]],
      "stop",
    ]);
    expect(count("grep_search")).toBe(2);
    expect(count("read_file")).toBe(1); // this file did not change

    fs.appendFileSync(path.join(repo, SERVICE), "// edited by the user\n");
    await one.say("continue", [[["read_file", { filepath: SERVICE }]], "stop"]);
    expect(count("read_file")).toBe(2);
    expect(one.outputs().at(-1)).toContain("edited by the user");
  });

  it("git results count until the repository changes", async () => {
    const one = start("one");
    await one.say(REQUEST, [[["git_log", {}]], [["git_log", {}]], "stop"]);
    expect(count("git_log")).toBe(1);
    git("commit", "-q", "--allow-empty", "-m", "another");
    await one.say("continue", [[["git_log", {}]], "stop"]);
    expect(count("git_log")).toBe(2);
    expect(one.outputs().at(-1)).toContain("another");
  });

  it("the user can ask for a fresh look", async () => {
    const one = start("one");
    await one.say(REQUEST, [[["git_status", {}]], "stop"]);
    await one.say("check the status again", [[["git_status", {}]], "stop"]);
    expect(count("git_status")).toBe(2);
  });

  it("the same call twice in one step runs once", async () => {
    const one = start("one");
    const call: Call = ["grep_search", { query: "output" }];
    await one.say(REQUEST, [[call, call], "stop"]);
    expect(count("grep_search")).toBe(1);
  });

  it("a failure is never kept as a result; it may be retried, not for ever", async () => {
    const one = start("one");
    world.fail = (n) => (n === "grep_search" ? "invalid pattern" : undefined);
    const call: Step = [["grep_search", { query: "(" }]];
    await one.say(REQUEST, [call, call, call, "stop"]);
    expect(count("grep_search")).toBe(2);
    expect(one.outputs()[2]).toContain("failed 2 times in the same way");
    // once something was achieved, or the problem is gone, it runs again
    world.fail = undefined;
    await one.say("continue", [
      [["read_file", { filepath: SERVICE }]],
      [["grep_search", { query: "String" }]],
      "stop",
    ]);
    expect(count("grep_search")).toBe(3);
  });
});

describe("loops", () => {
  it("search A, search B, search A, search B: stopped, explained, redirected", async () => {
    const one = start("one");
    const a: Step = [["grep_search", { query: "output" }]];
    const b: Step = [["grep_search", { query: "details" }]];
    await one.say(REQUEST, [a, b, a, b, a, "stop"]);
    expect(count("grep_search")).toBe(2);
    expect(one.ledger().metrics.loops).toBe(1);
    expect(one.ledger().events.map((e) => e.kind)).toContain("loop");
    const told = one.requests[4];
    expect(told).toContain("You are going in circles");
    expect(told).toContain('"output": 1 match in ');
    expect(told).toContain("Do something else now");
    // the next thing it achieves ends it
    await one.say("go on", [[["read_file", { filepath: SERVICE }]], "stop"]);
    expect(taskView.looping("one")).toBe(false);
  });

  it("a reworded search that finds the same is recognised by its result", async () => {
    const one = start("one");
    await one.say(REQUEST, [
      [["grep_search", { query: "output" }]],
      [["grep_search", { query: "\\boutput\\b" }]],
      "stop",
    ]);
    expect(count("grep_search")).toBe(2);
    expect(one.outputs()[1]).toContain("Nothing in this result is new");
  });
});

describe("tasks", () => {
  it("another task does not overwrite the first, and `continue` asks which one", async () => {
    const one = start("one");
    await one.say(REQUEST, [[["read_file", { filepath: SERVICE }]], "stop"]);
    const first = one.ledger();
    const two = start("two");
    await two.say(
      "Implement pagination for the audit log endpoint with page and size query parameters",
      [[["read_file", { filepath: "a.ts" }]], "stop"],
    );
    expect(two.ledger().id).not.toBe(first.id);
    expect(loadTask(first.workspace, first.id)?.request).toContain("SHOP-142");
    expect(unfinishedTasks(first.workspace)).toHaveLength(2);

    restart("one");
    restart("two");
    const three = start("one");
    await three.say("continue", [
      [["get_task_state", { task: first.id }]],
      "Going on with it.",
    ]);
    expect(three.requests[0]).toContain("Do not guess: ask with ask_user");
    expect(three.requests[0]).toContain(first.id);
    await new Promise((r) => setTimeout(r, 20));
    expect(three.ledger().id).toBe(first.id);
  });

  it("a task cut off in the middle keeps what was known", async () => {
    const one = start("one");
    await one.say(REQUEST, [[["read_file", { filepath: SERVICE }]], "stop"]);
    runtimeStopped("one", one.session().history, false);
    await flushTasks();
    const { workspace, id } = one.ledger();
    restart("one");
    expect(loadTask(workspace, id)?.ops).toMatchObject([
      { tool: "read_file", target: SERVICE },
    ]);
  });

  it("a rejected or failed edit does not complete it", async () => {
    const one = start("one");
    world.fail = (n) =>
      n === "create_new_file" ? "File already exists" : undefined;
    await one.say(REQUEST, [
      [["create_new_file", { filepath: NEW_SPEC, contents: "x" }]],
      "Done, the test was added.",
      "Done.",
    ]);
    expect(one.ledger().status).toBe("waiting");
    expect(one.ledger().changes).toMatchObject([{ state: "failed" }]);
  });

  it("an edit counts once the editor applied it, and not when the user rejects it", async () => {
    const edit: Step = [
      [
        "multi_edit",
        {
          filepath: SERVICE,
          edits: [{ old_string: "String(id)", new_string: "id" }],
        },
      ],
    ];
    const fix = "Fix the output format in the requests service";
    const one = start("one");
    await one.say(fix, [
      [["read_file", { filepath: SERVICE }]],
      edit,
      "Fixed: the id is returned as it is.",
    ]);
    expect(fs.readFileSync(path.join(repo, SERVICE), "utf8")).toContain(
      "output: id",
    );
    expect(one.ledger()).toMatchObject({
      status: "completed",
      changes: [{ files: [SERVICE], state: "applied" }],
      verifications: [],
    });

    reset();
    world.acceptEdits = false;
    const two = start("two");
    await two.say(fix, [
      [["read_file", { filepath: SERVICE }]],
      edit,
      "Fixed.",
      "Fixed.",
    ]);
    expect(two.ledger().changes).toMatchObject([{ state: "rejected" }]);
    expect(two.ledger().status).not.toBe("completed");
  });

  it("tests that were not run are not reported as passed", async () => {
    const one = start("one");
    const steps = await one.say(REQUEST, [
      [["create_new_file", { filepath: NEW_SPEC, contents: "x\n" }]],
      "Added the test. All tests pass.",
      "Added the test; it was not run.",
      "Added the test; it was not run.",
    ]);
    // the claim was sent back, and then the answer that had still not asked the user about the run
    expect(steps).toBe(4);
    const [claimed, unasked] = one.requests.slice(-2);
    const untrue = "no test run passed since the last change";
    expect(claimed).toContain(untrue);
    expect(claimed).toContain("Call run_tests files=");
    expect(unasked).not.toContain(untrue);
    expect(unasked).toContain("Call run_tests files=");
    expect(one.ledger().status).toBe("waiting");
    expect(one.ledger().verifications).toEqual([]);
  });

  it("an announcement without action is sent back", async () => {
    const one = start("one");
    const steps = await one.say(REQUEST, [
      [["read_file", { filepath: SERVICE }]],
      "The format is wrong. I'll check the actual response formatting.",
      [["read_file", { filepath: SPEC }]],
      "stop",
      "stop",
    ]);
    expect(steps).toBeGreaterThanOrEqual(3);
    expect(count("read_file")).toBe(2);
  });

  it("other tests than the changed ones still need the user's word", async () => {
    const one = start("one");
    await one.say(REQUEST, [
      [["create_new_file", { filepath: NEW_SPEC, contents: "x\n" }]],
      [["run_tests", {}]],
      [["run_tests", { files: [NEW_SPEC] }]],
      "It fails as expected.",
    ]);
    expect(count("run_tests")).toBe(1);
    expect(one.outputs()[1]).toContain(`run_tests files=["${NEW_SPEC}"]`);
  });
});

describe("what an edit left behind", () => {
  const BUG =
    "Fix the bug in the requests service: details must return the id as a number";
  const edit: Step = [
    [
      "multi_edit",
      {
        filepath: SERVICE,
        edits: [{ old_string: "String(id)", new_string: "id" }],
      },
    ],
  ];
  const service = () => fs.readFileSync(path.join(repo, SERVICE), "utf8");
  const tested = () =>
    service().includes("String(")
      ? "Tests: 1 failed, 1 total"
      : "Tests: 1 passed, 1 total";

  it("finds a bug, fixes it, sees the diff from the file, verifies, completes", async () => {
    world.testResult = tested;
    const one = start("one");
    await one.say(`${BUG}. Run the tests.`, [
      [["grep_search", { query: "String" }]],
      [["read_file", { filepath: SERVICE }]],
      edit,
      [["run_tests", { files: [SPEC] }]],
      "The id is returned as a number now; the tests pass.",
    ]);
    const after = one.requests[3];
    expect(after).toContain("Diff of your last edits, read from the files");
    expect(after).toContain(
      `${SERVICE}\n@@ line 3\n-    return { output: String(id) };\n+    return { output: id };`,
    );
    expect(one.requests[4]).not.toContain("Diff of your last edits"); // shown once
    expect(one.ledger()).toMatchObject({
      status: "completed",
      changes: [
        { state: "applied", found: { onDisk: true, added: 1, removed: 1 } },
      ],
      verifications: [{ passed: true }],
    });
    // the text of the change belongs to the edit history, not to the task
    expect(JSON.stringify(one.ledger())).not.toContain("output: String");
  });

  it("understands a code path, then changes it without reading it again", async () => {
    world.testResult = tested;
    const one = start("one");
    await one.say("How does the requests service build the details response?", [
      [["read_file", { filepath: SERVICE }]],
      "It wraps the id with String().",
    ]);
    expect(one.ledger().changes).toEqual([]);
    await one.say("Now change it so that the id stays a number", [
      [["read_file", { filepath: SERVICE }]],
      edit,
      [["run_tests", { files: [SPEC] }]],
      "Changed; the tests pass.",
    ]);
    expect(count("read_file")).toBe(1);
    expect(service()).toContain("output: id");
    // running other tests was not asked for, so none ran, and the claim was sent back
    expect(one.ledger().verifications).toEqual([]);
    expect(one.requests.at(-1)).toContain("no test run passed since");
    expect(one.ledger().status).toBe("completed");
  });

  it("an accepted edit that was not saved does not complete the task until it is", async () => {
    world.saveEdits = false;
    const one = start("one");
    await one.say(BUG, [
      [["read_file", { filepath: SERVICE }]],
      edit,
      "Fixed.",
      "Fixed.",
    ]);
    expect(service()).toContain("String(id)");
    expect(one.requests[2]).toContain(`NOT SAVED: ${SERVICE}`);
    expect(one.ledger().status).not.toBe("completed");
    world.save();
    await one.say("saved, continue", ["The fix is in place."]);
    expect(one.requests.at(-1)).not.toContain("NOT SAVED");
    expect(one.ledger().status).toBe("completed");
  });
});

describe("what a task remembers", () => {
  it("how tests are written, commits with their files, and open questions", async () => {
    const one = start("one");
    await one.say(REQUEST, [
      [["read_file", { filepath: SPEC }]],
      [["git_show", { rev: "HEAD" }]],
      [
        [
          "save_task_state",
          { unknowns: ["Does the client rely on the string?"] },
        ],
      ],
      "stop",
      "stop",
    ]);
    const { workspace, id } = one.ledger();
    const saved = loadTask(workspace, id)!;
    expect(saved.commits).toMatchObject([
      {
        subject: "feat: request details",
        files: expect.arrayContaining([SPEC, SERVICE]),
      },
    ]);
    restart("one");
    const two = start("two");
    await two.say("continue", ["stop", "stop"]);
    expect(two.requests[0]).toContain(
      `Tests like ${SPEC} use check, suite; imports ./api`,
    );
    expect(two.requests[0]).toContain("feat: request details");
    expect(two.requests[0]).toContain(
      "Still unknown: Does the client rely on the string?",
    );
  });
});

describe("retries that make sense", () => {
  const missing: Step = [["read_file", { filepath: "src/new.ts" }]];
  const create = () => {
    fs.writeFileSync(path.join(repo, "src/new.ts"), "export const n = 1;\n");
    workspaceChanged(); // what the editor's file watcher reports
  };

  it("a call that failed twice runs again once the workspace is different", async () => {
    const one = start("one");
    world.fail = (name) => {
      // the user creates the file while the agent keeps asking for it
      if (name === "ls") create();
      return undefined;
    };
    await one.say("What does src/new.ts export?", [
      missing,
      missing,
      missing,
      [["ls", { dirPath: "src" }]],
      missing,
      "It exports n.",
    ]);
    expect(one.outputs()[2]).toContain("failed 2 times in the same way");

    expect(one.outputs()[4]).toContain("export const n");
  });

  it("the user's word is enough to try a failed call again", async () => {
    const one = start("one");
    await one.say("Read src/new.ts", [missing, missing, missing, "Not there."]);
    expect(count("read_file")).toBe(2);
    create();
    await one.say("I created it, try once more", [missing, "Done."]);
    expect(one.outputs().at(-1)).toContain("export const n");
  });

  it("running the same command on the user's request is not a repetition", async () => {
    const one = start("one");
    const run: Step = [["run_tests", { files: [SPEC] }]];
    for (const text of ["Run the tests", "run the tests", "run the tests now"])
      await one.say(text, [run, "Failed."]);
    expect(count("run_tests")).toBe(3);
  });

  it("a branch committed to in another work tree makes git results old", async () => {
    git("branch", "feature/deep/x");
    const one = start("one");
    const log: Step = [["git_log", { ref: "feature/deep/x" }]];
    await one.say("what is on feature/deep/x?", [log, "One commit."]);
    await new Promise((r) => setTimeout(r, 20));
    const other = path.join(tmp, "other-tree");
    fs.rmSync(other, { recursive: true, force: true });
    git("worktree", "add", "-q", other, "feature/deep/x");
    git("-C", other, "commit", "-q", "--allow-empty", "-m", "feat: elsewhere");
    await one.say("and now?", [log, "Two."]);
    expect(count("git_log")).toBe(2);
    expect(one.outputs().at(-1)).toContain("feat: elsewhere");
  });
});

describe("a step is done when something shows it", () => {
  const plan: Step = [
    [
      "update_plan",
      {
        goal: "Fix the id",
        steps: [
          { text: "Read the requests service", status: "in_progress" },
          { text: "Fix the conversion of the id" },
          { text: "Run the affected test" },
        ],
      },
    ],
  ];
  const done = (step: number): Step => [
    ["update_plan", { set: [{ step, status: "done" }] }],
  ];
  const plannedStatus = (one: ReturnType<typeof start>) =>
    one.ledger().steps.map((s) => s.state);

  it("saying so is not enough; the edit and the run are", async () => {
    world.testResult = "Tests: 1 passed, 1 total";
    const one = start("one");
    await one.say(
      "Fix the bug in the requests service: details must return the id as a number. Run the tests.",
      [
        plan,
        done(2),
        [["read_file", { filepath: SERVICE }]],
        done(1),
        [
          [
            "multi_edit",
            {
              filepath: SERVICE,
              edits: [{ old_string: "String(id)", new_string: "id" }],
            },
          ],
        ],
        done(2),
        done(3),
        [["run_tests", { files: [SPEC] }]],
        done(3),
        "Fixed and tested.",
      ],
    );
    const out = one.outputs();
    expect(out[1]).toContain("Not marked done");
    expect(out[5]).toContain("[x] 2. Fix the conversion");
    expect(out[6]).toContain("nothing was run since the last change");
    expect(out[8]).toContain("Progress: 3/3");
    expect(plannedStatus(one)).toEqual(["completed", "completed", "completed"]);
    expect(one.ledger().status).toBe("completed");
    expect(one.ledger().metrics).toMatchObject({
      callsToEdit: 2, // the edit included
      callsToVerify: 3,
    });
  });
});

describe("a task taken up after a restart", () => {
  it("gets the code it had read, current, and does not read it again", async () => {
    const one = start("one");
    await one.say(REQUEST, [
      [["read_file", { filepath: SPEC, startLine: 1, endLine: 30 }]],
      [["read_file", { filepath: SERVICE }]],
      [
        [
          "save_task_state",
          { findings: ["details() wraps the id with String()"] },
        ],
      ],
      "stop",
      "stop",
    ]);
    runtimeStopped("one", one.session().history, false);
    await flushTasks();
    restart("one");
    // changed while the extension was not running
    fs.appendFileSync(path.join(repo, SERVICE), "// edited meanwhile\n");
    world.executed = [];

    const two = start("two");
    await two.say("continue", [
      [["read_file", { filepath: SPEC, startLine: 1, endLine: 30 }]],
      [["create_new_file", { filepath: NEW_SPEC, contents: "x\n" }]],
      "stop",
      "stop",
    ]);
    const first = two.requests[0];
    expect(first).toContain("Code this unfinished task had already read");
    expect(first).toContain("return { output: String(id) };");
    expect(first).toContain(`${SERVICE} (changed since it was last read)`);
    expect(first).toContain("// edited meanwhile");
    expect(first).toContain("details() wraps the id with String()");
    // the two reads are the ones made for the resumption; the model's own ran nothing
    expect(count("read_file")).toBe(2);
    expect(two.outputs()[0]).toContain("collected already");
    expect(two.ledger().id).toBe(one.ledger()?.id ?? two.ledger().id);
    // it stays part of that one message and is not stored with the task
    const { workspace, id } = two.ledger();
    expect(JSON.stringify(loadTask(workspace, id))).not.toContain(
      "output: String",
    );
  });
});
