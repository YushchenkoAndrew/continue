import { describe, expect, it } from "vitest";
import {
  completion,
  createLedger,
  lostSince,
  nextStep,
  readLedger,
  recordChange,
  recordOp,
  recordVerification,
  renderBrief,
  renderTaskReport,
  stepProblem,
  syncPlan,
  TaskLedger,
} from "./taskLedger";
import {
  advanceParts,
  currentPart,
  handoffProblem,
  openParts,
  partDoubt,
  partProblem,
  setParts,
} from "./taskParts";

const make = () =>
  createLedger({
    id: "t1",
    workspace: "w",
    sessionId: "s1",
    request: "Migrate packages a, b and c to formatOutput and run their tests",
    now: 1000,
  });
const THREE = [
  "Migrate package a :: done when its tests pass",
  "2. Migrate package b :: its tests pass",
  "Migrate package c",
];
const edit = (t: TaskLedger, file: string, at: number) =>
  recordChange(
    t,
    { op: `${file}@${at}`, tool: "edit", files: [file], state: "applied" },
    at,
  );
const tests = (t: TaskLedger, label: string, at: number, passed = true) =>
  recordVerification(
    t,
    {
      op: `${label}@${at}`,
      ref: `E${at}`,
      kind: "tests",
      label,
      passed,
      summary: passed ? "3 passed" : "1 failed, 2 passed",
    },
    at,
  );
const plan = (t: TaskLedger, at: number, status: "done" | "pending" = "done") =>
  syncPlan(
    t,
    [
      { text: "Change the service", status },
      { text: "Run the tests", status },
    ],
    at,
  );

describe("the parts of a big task", () => {
  it("are taken over with what each is measured by, the first one under way", () => {
    const t = make();
    setParts(t, THREE, 1100);
    expect(t.parts!.map((p) => [p.id, p.title, p.state])).toEqual([
      ["P1", "Migrate package a", "active"],
      ["P2", "Migrate package b", "open"],
      ["P3", "Migrate package c", "open"],
    ]);
    expect(t.parts![0].criteria[0].kind).toBe("tests-pass");
    expect(nextStep(t)).toContain('Plan P1 "Migrate package a"');
  });

  it("one part is no parts", () => {
    const t = make();
    setParts(t, ["Do it all"], 1100);
    expect(t.parts).toBeUndefined();
  });

  it("a part ends when its steps are done and its check has passed, not before", () => {
    const t = make();
    setParts(t, THREE, 1100);
    plan(t, 1200, "pending");
    expect(advanceParts(t, 1201)).toBeUndefined();
    plan(t, 1300);
    expect(partProblem(t, t.parts![0])).toContain("nothing was changed");
    edit(t, "a/service.ts", 1400);
    plan(t, 1401);
    // its evidence was a run of the files as they were before
    expect(partProblem(t, t.parts![0])).toBe('"Run the tests" is open');
    syncPlan(t, [{ text: "Change the service", status: "done" }], 1402);
    expect(partProblem(t, t.parts![0])).toBe("not shown yet: its tests pass");
    tests(t, "jest a", 1500, false);
    plan(t, 1501);
    expect(partProblem(t, t.parts![0])).toBeDefined();
    expect(advanceParts(t, 1502)).toBeUndefined();
    // a change alone does not make a failed run good
    edit(t, "a/service.ts", 1600);
    expect(partProblem(t, t.parts![0])).toBeDefined();
    tests(t, "jest a", 1700);
    plan(t, 1701);
    expect(advanceParts(t, 1702)?.id).toBe("P1");
    expect(currentPart(t)?.id).toBe("P2");
    expect(t.steps).toEqual([]);
  });

  const firstDone = () => {
    const t = make();
    setParts(t, THREE, 1100);
    recordOp(
      t,
      {
        key: "read",
        tool: "read_file",
        target: "a/service.ts",
        status: "ok",
        summary: "a/service.ts lines 1-9 of 9",
        novel: true,
        ref: "E1",
      },
      1200,
    );
    edit(t, "a/service.ts", 1400);
    tests(t, "jest a", 1500);
    plan(t, 1501);
    advanceParts(t, 1502);
    return t;
  };

  it("what an earlier part did proves nothing for the next", () => {
    const t = firstDone();
    expect(stepProblem(t, "Change the service")).toBe("no edit was applied");
    expect(stepProblem(t, "Run the tests")).toContain("nothing was run");
    plan(t, 1600);
    expect(partProblem(t, currentPart(t)!)).toContain("nothing was changed");
  });

  it("the handoff is written from what was executed and is checked", () => {
    const t = firstDone();
    const p = t.parts![0];
    expect(p.handoff).toMatchObject({
      changed: [{ file: "a/service.ts" }],
      checks: [{ label: "jest a", outcome: "PASSED", ref: "E1500" }],
      refs: ["E1"],
    });
    expect(handoffProblem(t, p, { ...p.handoff!, changed: [] })).toContain(
      "a/service.ts is missing",
    );
    expect(handoffProblem(t, p, { ...p.handoff!, checks: [] })).toBe(
      "the runs are missing",
    );
    expect(handoffProblem(t, p, { ...p.handoff!, refs: ["E77"] })).toContain(
      "is not there",
    );
  });

  it("the task is not finished before its parts are", () => {
    const t = firstDone();
    expect(completion(t).open.join()).toContain("part P2: Migrate package b");
    expect(completion(t).open.join()).toContain("part P3");
  });

  it("a finished part is in doubt when its check fails later or its files change", () => {
    const t = firstDone();
    expect(partDoubt(t, t.parts![0])).toBeUndefined();
    edit(t, "a/service.ts", 1600);
    expect(partDoubt(t, t.parts![0])).toContain("changed after its check");
    expect(openParts(t)[0]).toContain("part P1 again");
    tests(t, "jest a", 1700, false);
    expect(partDoubt(t, t.parts![0])).toContain("jest a fails now");
    tests(t, "jest a", 1800);
    expect(partDoubt(t, t.parts![0])).toBeUndefined();
  });

  it("a new list keeps what is done and what is under way; what is left out is noted", () => {
    const t = firstDone();
    plan(t, 1600, "pending");
    setParts(t, ["Migrate package b", "Write the notes"], 1700);
    expect(t.parts!.map((p) => `${p.id} ${p.state} ${p.title}`)).toEqual([
      "P1 done Migrate package a",
      "P2 active Migrate package b",
      "P4 open Write the notes",
    ]);
    expect(t.parts![1].criteria).toHaveLength(1);
    expect(t.steps).toHaveLength(2);
    expect(t.events.at(-1)?.text).toBe("P3 left out: Migrate package c");
  });

  it("is told at the end of a request, and in the report in full", () => {
    const t = firstDone();
    const brief = renderBrief(t);
    expect(brief).toContain("Parts of the task (1 of 3 done");
    expect(brief).toMatch(
      /P1 done: Migrate package a\. changed a\/service\.ts; jest a: PASSED \[E1500\]/,
    );
    expect(brief).toMatch(/P2 NOW: Migrate package b\. Done when: its tests/);
    expect(brief).toContain("P3 later");
    expect(renderTaskReport(t)).toContain("results: E1");
  });

  it("survives storage, and a store without it is a loss", () => {
    const t = firstDone();
    const back = readLedger(JSON.parse(JSON.stringify(t)))!;
    expect(back.parts).toEqual(t.parts);
    expect(lostSince(t, { ...back, parts: undefined })).toBe(
      "finished parts are missing",
    );
    const { parts: _, ...old } = JSON.parse(JSON.stringify(t));
    expect(readLedger(old)!.parts).toBeUndefined();
  });
});
