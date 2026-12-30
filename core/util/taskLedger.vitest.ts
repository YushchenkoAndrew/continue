import { describe, expect, it } from "vitest";

import {
  addCommits,
  addCriteria,
  addFinding,
  chooseTask,
  commitsIn,
  completion,
  continueLedger,
  createLedger,
  criteriaState,
  investigationsSinceReady,
  lookupProblem,
  isTestTask,
  ledgerFromRuntime,
  readLedger,
  readyToImplement,
  recordChange,
  recordInspection,
  recordOp,
  recordVerification,
  renderBrief,
  setUnknowns,
  stageOf,
  summaryOf,
  syncPlan,
  TaskLedger,
  testConvention,
  verificationOf,
} from "./taskLedger";

const TICKET = `SHOP-142 Request details returns the wrong output format

The details endpoint returns the output as a string. Create an e2e test that shows the bug.`;

const make = (request = TICKET, id = "t1"): TaskLedger =>
  createLedger({ id, workspace: "w", sessionId: "s1", request, now: 1000 });
const op = (t: TaskLedger, tool: string, target: string, at = 2000) =>
  recordOp(
    t,
    {
      key: `${tool}:${target}`,
      tool,
      target,
      status: "ok",
      summary: `${target} lines 1-50 of 90`,
      novel: true,
    },
    at,
  );
const edit = (t: TaskLedger, file: string, at: number, id = file) =>
  recordChange(
    t,
    { op: id, tool: "create_new_file", files: [file], state: "applied" },
    at,
  );
const SPEC = "src/requests/__tests__/requests.e2e-spec.ts";

describe("a new task", () => {
  it("knows what has to be delivered", () => {
    const t = make();
    expect(t.deliverable).toBe("Create an e2e test that shows the bug.");
    expect(t.criteria.map((c) => c.kind)).toEqual(["test-change", "tests-run"]);
    expect(make("fix the rounding in totals").criteria).toMatchObject([
      { kind: "change" },
    ]);
    expect(make("what does the router do?").criteria).toEqual([]);
    expect(isTestTask("why does the test fail?")).toBe(false);
  });

  it("does not keep credentials", () => {
    const t = make("fix login, password: hunter2secret and go on");
    expect(JSON.stringify(t)).not.toContain("hunter2secret");
  });
});

describe("which task a message is about", () => {
  const others = [
    summaryOf(make("Add the supplier export to the reports module", "a")),
    summaryOf(make("Fix rounding of totals in the invoice service", "b")),
  ];

  it("resumes the only unfinished task, or the one that is named", () => {
    expect(chooseTask("continue", undefined, [others[0]])).toEqual({
      action: "continue",
      id: "a",
    });
    expect(
      chooseTask("continue with the invoice rounding", undefined, others),
    ).toEqual({ action: "continue", id: "b" });
  });

  it("asks when several fit instead of picking one", () => {
    expect(chooseTask("continue", undefined, others)).toEqual({
      action: "ask",
      ids: ["a", "b"],
    });
  });

  it("the same request in another conversation is the same task", () => {
    expect(chooseTask(TICKET, undefined, [summaryOf(make())])).toEqual({
      action: "continue",
      id: "t1",
    });
    expect(
      chooseTask("Look at SHOP-142 please", undefined, [summaryOf(make())]),
    ).toMatchObject({ action: "continue" });
  });

  it("an unrelated request is a new task and leaves the others alone", () => {
    const text =
      "Implement pagination for the audit log endpoint, with page and size query parameters";
    expect(chooseTask(text, undefined, others)).toEqual({ action: "new" });
    expect(chooseTask(text, make(), others)).toEqual({ action: "new" });
  });

  it("follow-ups belong to the current task", () => {
    for (const text of [
      "also cover the empty case",
      "use supertest",
      "why?",
      "continue",
    ])
      expect(chooseTask(text, make(), others), text).toEqual({
        action: "continue",
        id: "t1",
      });
  });
});

describe("completion follows evidence", () => {
  it("a test task: written, then executed, whatever the result", () => {
    const t = make();
    expect(completion(t).done).toBe(false);
    edit(t, SPEC, 3000);
    expect(criteriaState(t).map((c) => c.met)).toEqual([true, false]);
    expect(stageOf(t)).toBe("verify");
    recordVerification(
      t,
      {
        op: "v",
        kind: "tests",
        label: "npx jest",
        passed: false,
        summary: "1 failed",
      },
      4000,
    );
    expect(completion(t)).toEqual({ done: true, open: [] });
    // editing afterwards makes that run say nothing about the files as they are now
    edit(t, SPEC, 5000, "second");
    expect(completion(t).open).toEqual(["The test was executed"]);
  });

  it("failed, rejected and pending edits complete nothing", () => {
    for (const state of ["failed", "rejected", "pending"] as const) {
      const t = make("fix the rounding in totals");
      recordChange(
        t,
        { op: "1", tool: "multi_edit", files: ["a.ts"], state },
        2,
      );
      expect(completion(t).done, state).toBe(false);
    }
  });

  it("criteria that say the tests pass need a run that passed", () => {
    const t = make("fix the rounding in totals");
    addCriteria(t, ["Unit tests pass", "Lint is clean, build succeeds"], 2);
    edit(t, "a.ts", 10);
    const run = (passed: boolean, at: number) =>
      recordVerification(
        t,
        { op: `v${at}`, kind: "tests", label: "jest", passed, summary: "" },
        at,
      );
    run(false, 20);
    expect(completion(t).open).toContain("Unit tests pass");
    run(true, 30);
    expect(completion(t).open).toEqual(["Lint is clean, build succeeds"]);
  });

  it("open steps and a blocker keep it open, with the reason", () => {
    const t = make("fix the rounding in totals");
    edit(t, "a.ts", 10);
    syncPlan(
      t,
      [
        { text: "Change totals", status: "done" },
        { text: "Update docs", status: "blocked", note: "no access" },
      ],
      20,
    );
    expect(t.steps[0]).toMatchObject({
      state: "completed",
      evidence: ["create_new_file a.ts"],
    });
    expect(completion(t).open).toEqual(["blocked: Update docs: no access"]);
    expect(stageOf(t)).toBe("blocked");
  });

  it("recognises test runs in the terminal by their output", () => {
    expect(
      verificationOf("npx jest a.spec.ts", "Tests: 2 passed, 2 total"),
    ).toMatchObject({ kind: "tests", passed: true });
    expect(
      verificationOf("npm test", "Tests: 1 failed, 2 passed"),
    ).toMatchObject({ passed: false });
    // it ran, but nothing says that it passed, or that it failed
    expect(verificationOf("npm test", "")).toMatchObject({
      passed: false,
      unclear: true,
    });
    expect(
      verificationOf("npm test", "Started in the background and NOT finished"),
    ).toBeUndefined();
    expect(verificationOf("npm install", "added 3 packages")).toBeUndefined();
  });

  // the terminal tool sets FORCE_COLOR; these are lines of Jest as they come then
  const JEST = "JEST_TEST_TYPE=e2e node node_modules/jest/bin/jest.js a";
  const PASSED =
    "\u001b[1mTest Suites: \u001b[22m\u001b[1m\u001b[32m1 passed\u001b[39m\u001b[22m, 1 total\n\u001b[1mTests:       \u001b[22m\u001b[1m\u001b[32m24 passed\u001b[39m\u001b[22m, 24 total";
  it("reads the result of tests that were printed in colour", () => {
    expect(verificationOf(JEST, PASSED)).toEqual({
      kind: "tests",
      label: JEST,
      passed: true,
      summary: "Tests:       24 passed, 24 total",
    });
    const failed = verificationOf(
      JEST,
      PASSED.replace(/32m24 passed/, "31m1 failed\u001b[39m, 23 passed"),
    );
    expect(failed).toMatchObject({ passed: false });
    expect(failed!.unclear).toBeUndefined();
    expect(failed!.summary).toContain("1 failed");
  });

  it("a step that was blocked until the test may run is done once it ran", () => {
    const t = make();
    edit(t, SPEC, 3000);
    const step = { text: "Run the test to verify", note: "needs permission" };
    syncPlan(t, [{ ...step, status: "blocked" }], 3100);
    expect(t.blocker).toContain("needs permission");
    recordVerification(t, { op: "r", ...verificationOf(JEST, PASSED)! }, 4000);
    expect(t.blocker).toBeUndefined();
    expect(t.steps[0].state).toBe("completed");
  });

  it("does not call an outcome it cannot read a failure", () => {
    const t = make();
    edit(t, SPEC, 3000);
    recordVerification(
      t,
      { op: "r", ...verificationOf("npx jest a | tail -n 2", "Time: 3 s")! },
      4000,
    );
    expect(renderBrief(t)).toContain("OUTCOME UNCLEAR");
    expect(renderBrief(t)).not.toContain("FAILED");
    // preparing the database is no test run, whatever its name
    expect(
      verificationOf("npm run test:db:bootstrap 2>&1 | tail", "done"),
    ).toBeUndefined();
    expect(verificationOf("npm run test:e2e", "3 passed")).toBeDefined();
  });
});

describe("from investigating to implementing", () => {
  it("a test needs a test to follow and the code it is about", () => {
    const t = make();
    op(t, "grep_search", "output");
    op(t, "read_file", SPEC);
    expect(readyToImplement(t)).toBe(false);
    op(t, "read_file", "src/requests/requests.service.ts");
    expect(readyToImplement(t)).toBe(true);
    expect(stageOf(t)).toBe("decide");
    expect(renderBrief(t)).toContain(`Write the test now, following ${SPEC}.`);
    op(t, "grep_search", "format");
    op(t, "read_file", "src/app.module.ts");
    // reading on is part of the work, searching on may not be
    expect(investigationsSinceReady(t)).toBe(1);
    edit(t, SPEC, 3000);
    expect(investigationsSinceReady(t)).toBe(0);
  });
});

describe("looking on", () => {
  const ready = () => {
    const t = make();
    op(t, "read_file", SPEC);
    op(t, "read_file", "src/requests/requests.service.ts");
    return t;
  };

  it("ends for searches, not for files that were not read yet", () => {
    const t = ready();
    for (let i = 0; i < 12; i++) op(t, "read_file", `src/part-${i}.ts`);
    expect(lookupProblem(t, "read_file")).toBeUndefined();
    expect(lookupProblem(t, "grep_search")).toBeUndefined();
    for (let i = 0; i < 10; i++) op(t, "grep_search", `word ${i}`);
    expect(lookupProblem(t, "grep_search")).toContain("10 lookups were made");
    expect(lookupProblem(t, "grep_search")).toContain("can still be read");
    expect(lookupProblem(t, "read_file")).toBeUndefined();
  });

  it("does end when the whole repository is read", () => {
    const t = ready();
    for (let i = 0; i < 45; i++) op(t, "read_file", `src/part-${i}.ts`);
    expect(lookupProblem(t, "read_file")).toContain("lookups were made");
  });
});

describe("findings", () => {
  it("a disproved explanation only comes back with new evidence", () => {
    const t = make();
    const text = "The last commit changed the response formatting";
    addFinding(
      t,
      { kind: "hypothesis", text, state: "disproved", evidence: "git_show" },
      1,
    );
    expect(
      addFinding(t, { kind: "hypothesis", text, state: "supported" }, 2),
    ).toContain("Already disproved");
    expect(t.findings).toMatchObject([{ state: "disproved" }]);
    expect(
      addFinding(
        t,
        {
          kind: "hypothesis",
          text,
          state: "supported",
          evidence: "the serializer moved",
        },
        3,
      ),
    ).toBeUndefined();
    expect(t.findings).toMatchObject([{ state: "supported" }]);
  });
});

describe("the brief", () => {
  it("is short, complete and free of source text", () => {
    const t = make();
    for (let i = 0; i < 80; i++) op(t, "read_file", `src/f${i}.ts`);
    expect(t.ops.length).toBeLessThanOrEqual(60);
    edit(t, SPEC, 3000);
    const brief = renderBrief(t);
    expect(brief.length).toBeLessThan(2500);
    expect(brief).toContain("nothing was run. Do not say that tests pass.");
    expect(brief).toContain(`Files changed: ${SPEC}`);
    // taken up in another conversation it carries the request itself
    expect(renderBrief(t, true)).toContain("returns the output as a string");
  });
});

describe("a ledger from disk", () => {
  it("gets defaults for missing fields and is refused when it is not one", () => {
    const { v, id, workspace, request, createdAt } = make();
    const old = readLedger({ v, id, workspace, request, createdAt });
    expect(old).toMatchObject({ id, ops: [], metrics: { reused: 0 } });
    for (const bad of [undefined, {}, { v: 2, id }, "x"])
      expect(readLedger(bad)).toBeUndefined();
  });

  it("says that it goes on in another conversation", () => {
    const t = make();
    t.status = "interrupted";
    continueLedger(t, "s2", "continue", 9000);
    expect(t).toMatchObject({ status: "active", sessions: ["s1", "s2"] });
    expect(t.events.at(-1)).toMatchObject({ kind: "resumed" });
    expect(t.followUps).toEqual([]);
  });
});

describe("what is found in the files", () => {
  it("an edit that is not saved meets nothing and is named", () => {
    const t = make("fix the rounding in totals");
    edit(t, "a.ts", 3000);
    expect(completion(t).done).toBe(true); // nothing is known against it
    const found = { onDisk: false, added: 3, removed: 1 };
    expect(recordInspection(t, "a.ts", found, 3001)).toBe(true);
    expect(recordInspection(t, "a.ts", found, 3002)).toBe(false);
    expect(completion(t)).toMatchObject({ done: false });
    expect(completion(t).open).toContain("save a.ts");
    expect(renderBrief(t)).toContain("NOT SAVED: a.ts");
    recordInspection(t, "a.ts", { ...found, onDisk: true }, 3003);
    expect(completion(t).done).toBe(true);
    expect(renderBrief(t)).toContain("a.ts (+3 -1)");
    recordInspection(t, "a.ts", { ...found, gone: true }, 3004);
    expect(completion(t).open).toContain("a.ts no longer on disk");
    expect(renderBrief(t)).not.toContain("NOT SAVED");
  });
});

describe("commits, conventions, open questions", () => {
  it("a commit keeps its files, and says when it is about something else", () => {
    const shown = [
      "repository: shop",
      "commit 0123456789abcdef0123456789abcdef01234567",
      "author: Ann · date: 2026-01-01 · parents: none (root)",
      "subject: feat: details | second",
      "2 file(s) changed, +3 -1",
      "  M +2 -1 src/requests/requests.service.ts",
      "  R +1 -0 old name.ts -> new name.ts [lock/generated: patch omitted]",
    ].join("\n");
    const [c] = commitsIn("git_show", shown);
    expect(c).toEqual({
      hash: "0123456789",
      subject: "feat: details | second",
      files: ["src/requests/requests.service.ts", "new name.ts"],
    });
    const t = make();
    addCommits(t, [{ ...c, files: [] }, c], 2000);
    expect(t.commits).toHaveLength(1);
    op(t, "read_file", "src/other.ts");
    expect(renderBrief(t)).toContain("(none of the files read so far)");
    op(t, "read_file", "src/requests/requests.service.ts");
    expect(renderBrief(t)).not.toContain("(none of the files read so far)");
    expect(commitsIn("read_file", shown)).toEqual([]);
  });

  it("how tests are written is taken from one, whatever the framework", () => {
    expect(
      testConvention(
        "a.spec.ts",
        `1| import { api } from './api';\n2| suite('a', () => {\n3|   if ("x" in y) {\n4|   check('b', async () => {\n5|     expect(await api("/secret")).toBe(1);`,
      ),
    ).toBe("Tests like a.spec.ts use suite, check; imports ./api");
    expect(
      testConvention("test_a.py", "import pytest\nasync def test_x(db):\n"),
    ).toContain("use test");
    expect(
      testConvention("a_spec.rb", 'describe "cart" do\n  it "adds" do\n'),
    ).toContain("use describe, it");
    expect(testConvention("a.txt", "nothing here")).toBeUndefined();
  });

  it("open questions are replaced, not piled up", () => {
    const t = make();
    addFinding(t, { kind: "fact", text: "ids are numbers" }, 1);
    setUnknowns(t, ["who calls it?", "is it cached?"], 2);
    setUnknowns(t, ["is it cached?"], 3);
    expect(renderBrief(t, true)).toContain("Still unknown: is it cached?");
    expect(renderBrief(t, true)).not.toContain("who calls it");
    setUnknowns(t, [], 4);
    expect(renderBrief(t, true)).not.toContain("Still unknown");
    expect(t.findings).toHaveLength(1);
  });
});

describe("tasks from before they were recorded", () => {
  const rt = {
    sessionId: "old",
    taskId: "m1",
    request: TICKET,
    status: "interrupted",
    startedAt: 10,
    updatedAt: 20,
    files: [
      { path: "a.ts", read: true, modified: false },
      { path: "b.ts", read: false, modified: false },
    ],
    ops: [],
    edits: [],
  };
  it("keeps the request and the files that were read, and claims nothing more", () => {
    const t = ledgerFromRuntime(rt, "w")!;
    expect(t).toMatchObject({
      id: "session-old",
      status: "interrupted",
      sessions: ["old"],
      updatedAt: 20,
    });
    expect(t.ops.map((o) => o.target)).toEqual(["a.ts"]);
    expect(completion(t).done).toBe(false);
    expect(t.verifications).toEqual([]);
  });
  it("leaves out what was finished or only a question", () => {
    expect(ledgerFromRuntime({ ...rt, status: "completed" }, "w")).toBe(
      undefined,
    );
    expect(
      ledgerFromRuntime({ ...rt, request: "what does the router do?" }, "w"),
    ).toBe(undefined);
    expect(
      ledgerFromRuntime(
        {
          ...rt,
          request: "fix the rounding in totals",
          status: "waiting",
          edits: [
            { op: "e", tool: "x", files: ["a.ts"], decision: "accepted" },
          ],
        },
        "w",
      ),
    ).toBe(undefined);
  });
});
