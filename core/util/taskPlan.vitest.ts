import { beforeEach, describe, expect, it } from "vitest";
import {
  chooseTask,
  completion,
  continueLedger,
  createLedger,
  invalidateOp,
  lookupProblem,
  lostSince,
  nextStep,
  readLedger,
  readyToImplement,
  recordChange,
  recordOp,
  recordRepeat,
  recordVerification,
  renderBrief,
  renderTaskReport,
  setLedgerStatus,
  summaryOf,
  syncPlan,
  type TaskLedger,
} from "./taskLedger";
import {
  advanceParts,
  circleIn,
  currentPart,
  partOf,
  partView,
  plannedOrder,
  setParts,
  stageOfPart,
} from "./taskParts";
import {
  answered,
  belongsElsewhere,
  heard,
  itemsToTake,
  lastRunDue,
  outcome,
  planCreated,
  questionsDue,
  renderOutcome,
  setAside,
  settleItem,
  showItem,
  standingOf,
  verifiedTogether,
  withoutItems,
} from "./taskPlan";

/**
 * R1 ──> R3        R4 ──> R5
 * R2               R6
 */
const GRAPH = [
  "R1. [Blocking] The getter returns the wrong column — src/entity.ts:599\n\nThe example 12,345 returns 0.",
  "R2. [Blocking] The rate is rounded — src/rate.ts:3\n\nIt shows 1230.",
  "R3. [Blocking] The dashboard mixes currencies — src/dashboard.ts:9\n\nDepends on R1. The date is not known.",
  "R4. [Blocking] Levels are compared as text — src/level.ts:5\n\n9000 > 10000.",
  "R5. [Blocking] The approver is not notified — src/notice.ts:7\n\nOnly after R4.",
  "R6. [Non-blocking] Fixtures ignore overrides — src/factory.ts:78\n\ncreatePlan({savings: 12345}).",
].join("\n\n");

let now = 1000;
beforeEach(() => (now = 1000));
const make = (request = GRAPH) =>
  createLedger({
    id: "t1",
    workspace: "w",
    sessionId: "s1",
    request,
    now: ++now,
    items: itemsToTake(request),
  });
const look = (t: TaskLedger, file: string, key = file) =>
  recordOp(
    t,
    {
      key,
      tool: "read_file",
      target: file,
      status: "ok",
      summary: `${file} lines 1-9 of 9`,
      novel: true,
      ref: `E${++t.lastRef}`,
      version: "f:1",
    },
    ++now,
  );
const edit = (t: TaskLedger, file: string, state: any = "applied") =>
  recordChange(
    t,
    { op: `${file}@${++now}`, tool: "multi_edit", files: [file], state },
    now,
  );
const test = (t: TaskLedger, file: string, passed = true) =>
  recordVerification(
    t,
    {
      op: `run@${++now}`,
      kind: "tests",
      label: `npx vitest run ${file}`,
      passed,
      summary: passed ? "2 passed" : "1 failed",
    },
    now,
  );
const item = (t: TaskLedger, update: any, noTests?: string) =>
  settleItem(t, update, ++now, noTests) as { problem?: string; text?: string };
/** All of the work for the task under way. */
function work(t: TaskLedger, file: string) {
  look(t, file);
  edit(t, file);
  test(t, file.replace(".ts", ".test.ts"));
}
const finish = (t: TaskLedger, file: string) => {
  work(t, file);
  return item(t, { status: "done", note: "cause and change" });
};
const states = (t: TaskLedger) =>
  Object.fromEntries(t.parts!.map((p) => [p.id, p.state]));
const active = (t: TaskLedger) =>
  t.parts!.filter((p) => p.state === "active").map((p) => p.id);

describe("a list becomes a plan", () => {
  it("each finding with its id, its words, its criterion; the first one under way", () => {
    const t = make();
    expect(t.parts!.map((p) => p.id).join()).toBe("R1,R2,R3,R4,R5,R6");
    expect(t.parts!.map((p) => p.text).join("\n\n")).toBe(GRAPH);
    expect(t.parts!.every((p) => p.criteria.length > 0)).toBe(true);
    expect(active(t)).toEqual(["R1"]);
    expect(t.request).toBe(GRAPH);
    expect(t.implementation).toBe(true);
    const plan = planCreated(t);
    expect(plan).toContain("Plan: 6 tasks, one at a time");
    expect(plan).toContain("Order: R1 → R2 → R3 → R4 → R5 → R6");
    expect(plan).toContain(
      "R3 [Blocking] The dashboard mixes currencies, after R1",
    );
  });

  it("without the words for it a review still asks for changes", () => {
    // no "fix", "add" or "implement" in it
    const t = make(
      "R1. [Blocking] The getter zeros the chart — a.ts:1\nR6. [Non-blocking] Fixtures ignore overrides — b.ts:2",
    );
    expect(t.implementation).toBe(true);
    expect(completion(t).done).toBe(false);
  });

  it("what is blocking comes first, what is needed before what needs it", () => {
    const t = make(
      "R1. [Low] a is wrong\nR2. [Blocking] b is wrong, needs R4\nR3. [Blocking] c is wrong\nR4. d is wrong",
    );
    expect(plannedOrder(t)).toEqual(["R3", "R4", "R2", "R1"]);
    expect(planCreated(t)).toContain("what is blocking comes first");
    const said = make(
      "Fix these in this order:\nR1. [Low] a is wrong\nR2. [Blocking] b is wrong\n",
    );
    expect(plannedOrder(said)).toEqual(["R1", "R2"]);
  });

  it("one that several others wait for comes before its equals", () => {
    const t = make(
      "R1: a fails\nR2: b fails\nR3: c fails, after R2\nR4: d fails, after R2",
    );
    expect(plannedOrder(t)).toEqual(["R2", "R1", "R3", "R4"]);
  });

  it("a circle is found, said and opened, not waited in", () => {
    const t = make(
      "R1: a fails, needs R3\nR2: b fails, needs R1\nR3: c fails, needs R2",
    );
    expect(circleIn(t.parts!)).toBeUndefined();
    expect(active(t)).toEqual(["R1"]);
    expect(plannedOrder(t)).toEqual(["R1", "R2", "R3"]);
    expect(planCreated(t)).toContain("Waits in a circle: R1 → R3 → R2 → R1");
    expect(renderBrief(t)).toContain("Tell the user");
  });

  it("the message goes to the model without the text of its tasks, which come one at a time", () => {
    const message = `From the review.\n\n${GRAPH}\n\nRun the tests of each of them.`;
    const t = make(message);
    const sent = withoutItems(t, message);
    expect(sent).toMatch(/^From the review\./);
    expect(sent).toMatch(/Run the tests of each of them\.$/);
    expect(sent).toContain("R1, R2, R3, R4, R5, R6");
    expect(sent).not.toContain("12,345");
    const brief = renderBrief(t);
    expect(brief).toContain("The example 12,345 returns 0.");
    expect(brief).not.toContain("It shows 1230.");
    expect(brief).not.toContain("src/rate.ts");
    // every one can be had
    expect(showItem(t, "R2")).toContain("It shows 1230.");
    // a message that is not on the list stays as it is
    expect(withoutItems(t, "R8: x is wrong\nR9: y is wrong")).toContain(
      "R8: x",
    );
  });
});

describe("one at a time", () => {
  it("done is what was executed, not what is said", () => {
    const t = make();
    expect(item(t, { status: "done" }).problem).toContain(
      "nothing was changed for it",
    );
    look(t, "src/entity.ts");
    edit(t, "src/entity.ts", "pending");
    expect(item(t, { status: "done" }).problem).toContain("waits for the user");
    edit(t, "src/entity.ts");
    t.changes = t.changes.filter((c) => c.state === "applied");
    // changed, and nothing was run
    expect(stageOfPart(t, t.parts![0])).toBe("verifying");
    expect(item(t, { status: "done" }).problem).toContain(
      "nothing was run since",
    );
    test(t, "src/entity.test.ts", false);
    expect(stageOfPart(t, t.parts![0])).toBe("correcting");
    expect(item(t, { status: "done", note: "x" }).problem).toContain(
      "FAILED, 1 failed",
    );
    // a change does not make a failed run good
    edit(t, "src/entity.ts");
    test(t, "src/entity.test.ts");
    const res = item(t, { status: "done", note: "the wrong column" });
    expect(res.text).toMatch(
      /^R1 done and verified \(2 passed\)\nNow R2 \[Blocking\]/,
    );
    expect(t.parts![0]).toMatchObject({
      state: "done",
      verified: true,
      note: "the wrong column",
      handoff: { changed: [{ file: "src/entity.ts" }] },
    });
    expect(active(t)).toEqual(["R2"]);
  });

  it("without a run it is done but not verified, once that has been asked for and explained", () => {
    const t = make();
    look(t, "src/entity.ts");
    edit(t, "src/entity.ts");
    expect(item(t, { status: "done", note: "x" }).problem).toContain(
      "nothing was run",
    );
    expect(
      item(t, { status: "done", note: "needs a database" }).text,
    ).toContain("R1 done, NOT verified: needs a database");
    expect(standingOf(t, t.parts![0])).toBe("done, not verified");
    look(t, "src/rate.ts");
    edit(t, "src/rate.ts");
    // the user does not want it: nobody is asked for it
    expect(
      item(t, { status: "done" }, "the user refused the test run").text,
    ).toContain("NOT verified: the user refused");
  });

  it("work for one proves nothing for the next, and uses up nothing of its limits", () => {
    const t = make();
    for (let i = 0; i < 16; i++) look(t, `src/x${i}.ts`);
    for (let i = 0; i < 14; i++)
      recordOp(
        t,
        {
          key: `g${i}`,
          tool: "grep_search",
          target: `g${i}`,
          status: "ok",
          summary: "",
          novel: true,
        },
        ++now,
      );
    expect(lookupProblem(t, "grep_search")).toBeDefined();
    expect(finish(t, "src/entity.ts").text).toContain("Now R2");
    expect(readyToImplement(partView(t))).toBe(false);
    expect(lookupProblem(t, "grep_search")).toBeUndefined();
    expect(item(t, { status: "done", note: "x" }).problem).toContain(
      "nothing was changed for it",
    );
    expect(item(t, { status: "not_needed", note: "x" }).problem).toContain(
      "Nothing was looked at",
    );
    // a result of R1 that is used again counts as looked at
    recordRepeat(t, "src/entity.ts", "reused", ++now);
    expect(
      item(t, {
        status: "not_needed",
        note: "the rate is not rounded any more",
      }).text,
    ).toMatch(/^R2 nothing to change: the rate/);
  });

  it("another one cannot be closed ahead of its turn", () => {
    const t = make();
    expect(item(t, { id: "R4", status: "done", note: "x" }).problem).toBe(
      "R4 is not under way, R1 is. One at a time: finish R1 first.",
    );
    expect(item(t, { id: "R9", status: "done" }).problem).toContain(
      "no task R9",
    );
    expect(item(t, { status: "whatever" }).problem).toContain(
      "status is one of",
    );
    expect(states(t)).toMatchObject({ R1: "active", R4: "open" });
  });

  it("steps of a task that are all done and tested end it as well", () => {
    const t = make();
    syncPlan(t, [{ text: "Change the getter", status: "in_progress" }], ++now);
    work(t, "src/entity.ts");
    syncPlan(t, [{ text: "Change the getter", status: "done" }], ++now);
    expect(advanceParts(t, ++now)?.id).toBe("R1");
    expect(active(t)).toEqual(["R2"]);
    expect(t.steps).toEqual([]);
  });

  it("a file that only another task names is known as that", () => {
    const t = make();
    expect(belongsElsewhere(t, "src/level.ts")?.id).toBe("R4");
    expect(belongsElsewhere(t, "src/entity.ts")).toBeUndefined();
    expect(belongsElsewhere(t, "src/other.ts")).toBeUndefined();
  });

  it("what an earlier one did to the same file is said to the next", () => {
    const t = make("R1: a fails in src/a.ts:1\nR2: b fails in src/a.ts:90");
    finish(t, "src/a.ts");
    expect(renderBrief(t)).toContain(
      "R1 (verified) changed src/a.ts: cause and change. Keep that.",
    );
    expect(renderBrief(t)).not.toContain("R1: a fails in src/a.ts:1");
  });
});

describe("blocked, waiting, failed", () => {
  it("runs the graph of the specification to its end", () => {
    const t = make();
    const course: string[] = [];
    const at = () => currentPart(t)?.id;
    finish(t, "src/entity.ts");
    course.push(`R1 ${partOf(t, "R1")!.state}`);
    expect(at()).toBe("R2");
    finish(t, "src/rate.ts");
    course.push(`R2 ${partOf(t, "R2")!.state}`);
    expect(at()).toBe("R3");
    look(t, "src/dashboard.ts");
    item(t, {
      status: "blocked",
      note: "the date is not known",
      needs: "rateDate from finance",
    });
    course.push(`R3 ${partOf(t, "R3")!.state}`);
    expect(at()).toBe("R4");
    finish(t, "src/level.ts");
    course.push(`R4 ${partOf(t, "R4")!.state}`);
    expect(at()).toBe("R5");
    finish(t, "src/notice.ts");
    course.push(`R5 ${partOf(t, "R5")!.state}`);
    finish(t, "src/factory.ts");
    course.push(`R6 ${partOf(t, "R6")!.state}`);
    // nothing else can be done, and it is not tried again by itself
    expect(at()).toBeUndefined();
    expect(completion(t)).toEqual({
      done: false,
      open: ["R3 (blocked): The dashboard mixes currencies"],
    });
    expect(
      item(t, { id: "R3", status: "open", note: "again" }).problem,
    ).toBeUndefined();
    item(t, {
      status: "blocked",
      note: "the date is not known",
      needs: "rateDate from finance",
    });
    // now nothing has happened since
    expect(
      item(t, { id: "R3", status: "open", note: "again" }).problem,
    ).toContain("Nothing has changed since R3 was blocked");
    continueLedger(t, "s1", "The reporting date is 2026-12-31", ++now);
    expect(at()).toBe("R3");
    expect(renderBrief(t)).toContain(
      "Said since: The reporting date is 2026-12-31",
    );
    expect(renderBrief(t)).toContain(
      "It was given up before: the date is not known",
    );
    finish(t, "src/dashboard.ts");
    course.push(`R3 ${partOf(t, "R3")!.state}`);
    expect(course).toEqual([
      "R1 done",
      "R2 done",
      "R3 blocked",
      "R4 done",
      "R5 done",
      "R6 done",
      "R3 done",
    ]);
    expect(completion(t).done).toBe(true);
  });

  it("dependent ones wait, others go on, and a prerequisite that ends sets them free", () => {
    const t = make();
    look(t, "src/entity.ts");
    item(t, {
      status: "failed",
      note: "two callers want different things",
      needs: "a decision",
    });
    expect(standingOf(t, partOf(t, "R3")!)).toBe("waits for R1 (failed)");
    const course: string[] = [];
    while (currentPart(t)) {
      course.push(currentPart(t)!.id);
      finish(t, `src/${currentPart(t)!.id}.ts`);
    }
    // no deadlock and no waiting for what cannot come
    expect(course).toEqual(["R2", "R4", "R5", "R6"]);
    expect(
      outcome(t).map((g) => [g.title, g.parts.map((p) => p.id).join()]),
    ).toEqual([
      ["Completed and verified", "R2,R4,R5,R6"],
      ["Failed", "R1"],
      ["Waiting for another task", "R3"],
    ]);
    heard(t, "R1: use the default column for both", ++now);
    expect(active(t)).toEqual(["R1"]);
    finish(t, "src/entity.ts");
    expect(active(t)).toEqual(["R3"]);
  });

  it("a blocker needs its reason and what would solve it, and a look at the code first", () => {
    const t = make();
    expect(item(t, { status: "blocked" }).problem).toContain("what stops it");
    expect(item(t, { status: "blocked", note: "x" }).problem).toContain(
      "needs:",
    );
    expect(
      item(t, { status: "blocked", note: "x", needs: "y" }).problem,
    ).toContain("look first");
    look(t, "src/entity.ts");
    const res = item(t, { status: "blocked", note: "x", needs: "y" });
    expect(res.text).toBe(
      "R1 blocked: x. Needs: y\nR3 waits for it.\nNow R2 [Blocking] The rate is rounded",
    );
  });

  it("blocked by another task of the list means: after that one", () => {
    const t = make();
    look(t, "src/entity.ts");
    expect(
      item(t, { status: "blocked", note: "same code", needs: "R2" }).text,
    ).toContain("R1 comes after R2");
    expect(states(t)).toMatchObject({ R1: "open", R2: "active" });
    finish(t, "src/rate.ts");
    expect(active(t)).toEqual(["R1"]);
  });

  it("a circle made later is refused", () => {
    const t = make();
    expect(item(t, { id: "R4", after: ["R5"] }).problem).toContain(
      "circle: R4 → R5 → R4",
    );
    expect(partOf(t, "R4")!.after).toEqual([]);
  });

  it("the same cause: the other one stays on the list and ends with it", () => {
    const t = make();
    look(t, "src/entity.ts");
    expect(
      item(t, { id: "R2", status: "covered", needs: "R1", note: "same getter" })
        .text,
    ).toContain("R2 ends with R1");
    expect(states(t).R2).toBe("open");
    finish(t, "src/entity.ts");
    expect(partOf(t, "R2")).toMatchObject({
      state: "done",
      coveredBy: "R1",
      verified: true,
    });
    expect(active(t)).toEqual(["R3"]);
    expect(renderOutcome(t).join("\n")).toContain(
      "R2 The rate is rounded: same getter",
    );
  });

  it("one that needs two changes is taken apart and keeps its name", () => {
    const t = make();
    setParts(
      t,
      ["R1a the getter :: done when its tests pass", "R1b the list response"],
      ++now,
    );
    expect(t.parts!.map((p) => `${p.id} ${p.state}`).slice(0, 3)).toEqual([
      "R1 open",
      "R1a active",
      "R1b open",
    ]);
    finish(t, "src/entity.ts");
    finish(t, "src/list.ts");
    expect(partOf(t, "R1")).toMatchObject({ state: "done", verified: true });
    // nothing of the user's list can be dropped by naming others
    setParts(t, ["Something else"], ++now);
    expect(t.parts!.map((p) => p.id)).toEqual([
      "R1",
      "R1a",
      "R1b",
      "R2",
      "R3",
      "R4",
      "R5",
      "R6",
      "P1",
    ]);
  });

  it("put off once, and then done after everything else", () => {
    const t = make();
    item(t, { status: "later", note: "needs a long build" });
    expect(states(t)).toMatchObject({ R1: "deferred", R2: "active" });
    const course: string[] = [];
    while (currentPart(t) && course.length < 9) {
      course.push(currentPart(t)!.id);
      finish(t, `src/${currentPart(t)!.id}.ts`);
    }
    expect(course).toEqual(["R2", "R4", "R5", "R6", "R1", "R3"]);
  });

  it("questions wait until nothing else can be done; the answers stay with their task", () => {
    const t = make();
    setAside(
      t,
      {
        why: "Which column?",
        needs: "an answer",
        questions: [{ question: "Which column?" }],
      },
      ++now,
    );
    expect(active(t)).toEqual(["R2"]);
    expect(questionsDue(t)).toEqual([]);
    for (const f of ["rate", "level", "notice", "factory"])
      finish(t, `src/${f}.ts`);
    expect(questionsDue(t)).toEqual([{ id: "R1", question: "Which column?" }]);
    expect(nextStep(t)).toContain(
      "Ask the user with ask_user: R1: Which column?",
    );
    answered(
      t,
      [{ id: "R1", text: "Which column? The user: the default one" }],
      ++now,
    );
    expect(active(t)).toEqual(["R1"]);
    expect(renderBrief(t)).toContain("The user: the default one");
    expect(questionsDue(t)).toEqual([]);
  });

  it("a file it had looked at changes, and not by the agent: it is taken up again", () => {
    const t = make();
    look(t, "config.json");
    item(t, {
      status: "blocked",
      note: "no date",
      needs: "rateDate in config.json",
    });
    // the agent's own change of another file says nothing
    look(t, "src/rate.ts");
    edit(t, "src/rate.ts");
    invalidateOp(t, "src/rate.ts", "the file changed", ++now);
    expect(states(t).R1).toBe("blocked");
    invalidateOp(t, "config.json", "the file changed", ++now);
    expect(states(t).R1).toBe("open");
    // and not in the middle of another one
    expect(active(t)).toEqual(["R2"]);
    test(t, "src/rate.test.ts");
    item(t, { status: "done", note: "x" });
    expect(active(t)).toEqual(["R1"]);
  });
});

describe("what the user says in between", () => {
  it("more tasks are added, nothing that is done is lost", () => {
    const t = make();
    finish(t, "src/entity.ts");
    const more = "R7: The menu fails\nR8: The footer is wrong, needs R7";
    expect(chooseTask(more, t, [])).toEqual({ action: "continue", id: "t1" });
    continueLedger(t, "s1", more, ++now);
    expect(t.parts!.map((p) => p.id).join()).toBe("R1,R2,R3,R4,R5,R6,R7,R8");
    expect(states(t)).toMatchObject({ R1: "done", R2: "active", R8: "open" });
    expect(withoutItems(t, more)).not.toContain("The menu fails");
  });

  it("one that is done and not right is open again; a question about it changes nothing", () => {
    const t = make();
    finish(t, "src/entity.ts");
    heard(t, "What did you change for R1?", ++now);
    expect(states(t).R1).toBe("done");
    heard(t, "R1 is still wrong, it shows 5", ++now);
    expect(partOf(t, "R1")).toMatchObject({
      state: "open",
      said: ["R1 is still wrong, it shows 5"],
    });
  });

  it("left out means left out, and what depends on it says so", () => {
    const t = make();
    heard(t, "skip R1 please", ++now);
    expect(states(t)).toMatchObject({ R1: "skipped", R2: "active" });
    expect(standingOf(t, partOf(t, "R3")!)).toBe("waits for R1 (skipped)");
    expect(item(t, { id: "R1", status: "open", note: "x" }).problem).toContain(
      "The user has left out R1",
    );
  });

  it("another review with the same numbers is another task", () => {
    const t = make();
    const other =
      "R1: The invoice prints the tax of the previous customer in the footer\nR2: Exports of reports lose their header line when they are empty";
    expect(chooseTask(other, t, [])).toEqual({ action: "new" });
  });

  it("a list that comes later does not end what was asked for before", () => {
    const t = createLedger({
      id: "t1",
      workspace: "w",
      sessionId: "s1",
      request: "Add a dark mode to src/theme.ts",
      now: ++now,
    });
    look(t, "src/theme.ts");
    continueLedger(
      t,
      "s1",
      "Also:\n1. Fix the login\n2. Remove the old page",
      ++now,
      true,
    );
    expect(t.parts!.map((p) => `${p.id} ${p.state}`)).toEqual([
      "P1 active",
      "#1 open",
      "#2 open",
    ]);
    // what was done for it still counts for it
    expect(partView(t).ops).toHaveLength(1);
    expect(renderBrief(t)).toContain("Add a dark mode to src/theme.ts");
  });

  it("does not want tests: nobody is asked to run them", () => {
    const t = make(`${GRAPH}\n\nFix all of them, but do not run any tests.`);
    look(t, "src/entity.ts");
    edit(t, "src/entity.ts");
    expect(nextStep(t)).not.toContain("run_tests");
    finish(t, "src/entity.ts");
    expect(lastRunDue(t)).toEqual([]);
  });
});

describe("doubt, the last run, the report", () => {
  it("a later change of the same file puts an earlier task in doubt, until its tests ran again", () => {
    const t = make("R1: a fails in src/a.ts:1\nR2: b fails in src/a.ts:90");
    finish(t, "src/a.ts");
    look(t, "src/a.ts", "again");
    edit(t, "src/a.ts");
    test(t, "src/b.test.ts");
    item(t, { status: "done", note: "x" });
    // tests of something else do not settle it
    expect(standingOf(t, t.parts![0])).toContain(
      "in doubt: src/a.ts was changed after its check",
    );
    expect(completion(t).done).toBe(false);
    expect(verifiedTogether(t)).toBe(false);
    expect(lastRunDue(t)).toEqual(["src/a.test.ts"]);
    expect(nextStep(t)).toContain('run_tests files=["src/a.test.ts"]');
    test(t, "src/a.test.ts src/b.test.ts");
    expect(completion(t).done).toBe(true);
    expect(verifiedTogether(t)).toBe(true);
  });

  it("the report has every task in its group and does not call it done while one is open", () => {
    const t = make();
    finish(t, "src/entity.ts");
    look(t, "src/rate.ts");
    item(t, { status: "not_needed", note: "it is not rounded" });
    look(t, "src/dashboard.ts");
    item(t, { status: "blocked", note: "no date", needs: "a date" });
    look(t, "src/level.ts");
    edit(t, "src/level.ts");
    item(t, { status: "done", note: "x" });
    item(t, { status: "done", note: "needs a server" });
    look(t, "src/notice.ts");
    item(t, {
      status: "failed",
      note: "cannot be reproduced",
      needs: "an example",
    });
    heard(t, "skip R6", ++now);
    const report = renderOutcome(t).join("\n");
    expect(report.match(/^[A-Z][^\n]*:$/gm)).toEqual([
      "Completed and verified:",
      "Nothing to change:",
      "Completed, not verified:",
      "Blocked:",
      "Failed:",
      "Left out by the user:",
    ]);
    for (const p of t.parts!) expect(report).toContain(`- ${p.id} `);
    expect(nextStep(t)).toContain("do not say that all is done");
    expect(renderTaskReport(t)).toContain("[blocked] The dashboard");
  });
});

describe("kept over a restart", () => {
  const stored = (t: TaskLedger) => readLedger(JSON.parse(JSON.stringify(t)))!;

  it("everything about the list comes back, and the one under way says where it stood", () => {
    const t = make();
    finish(t, "src/entity.ts");
    look(t, "src/rate.ts");
    syncPlan(t, [{ text: "Change the rate", status: "in_progress" }], ++now);
    edit(t, "src/rate.ts");
    setLedgerStatus(t, "interrupted", ++now);
    const back = stored(t);
    expect(back.parts).toEqual(t.parts);
    expect(summaryOf(back)).toMatchObject({
      done: 1,
      total: 6,
      parts: ["R1", "R2", "R3", "R4", "R5", "R6"],
    });
    continueLedger(back, "s2", "continue", ++now);
    expect(active(back)).toEqual(["R2"]);
    const brief = renderBrief(back, true);
    expect(brief).toContain("- done: R1");
    expect(brief).toMatch(
      /interrupted \(verifying\).*look at src\/rate\.ts as it is now/,
    );
    expect(brief).toContain("It shows 1230.");
    test(back, "src/rate.test.ts");
    look(back, "src/rate.ts", "again");
    expect(renderBrief(back)).not.toContain("interrupted");
    expect(item(back, { status: "done", note: "x" }).text).toContain("Now R3");
  });

  it("a blocked one keeps its reason, and its steps when it comes back", () => {
    const t = make();
    look(t, "src/entity.ts");
    syncPlan(t, [{ text: "Change the getter", status: "in_progress" }], ++now);
    item(t, { status: "blocked", note: "no column", needs: "its name" });
    expect(t.steps).toEqual([]);
    const back = stored(t);
    expect(partOf(back, "R1")!.blocker).toMatchObject({
      why: "no column",
      needs: "its name",
    });
    heard(back, "R1: it is called savings", ++now);
    finish(back, "src/rate.ts");
    expect(active(back)).toEqual(["R1"]);
    expect(back.steps.map((s) => s.text)).toEqual(["Change the getter"]);
  });

  it("a state without a task of the user is damaged", () => {
    const t = make();
    finish(t, "src/entity.ts");
    const less = { ...t, parts: t.parts!.filter((p) => p.id !== "R4") };
    expect(lostSince(t, less)).toBe("tasks of the user are missing");
    // open again is no loss
    const again = stored(t);
    heard(again, "R1 is still wrong", ++now);
    expect(lostSince(t, again)).toBeUndefined();
  });

  it("a long review is kept to its last word", () => {
    const long = Array.from(
      { length: 12 },
      (_, i) =>
        `R${i + 1}: number ${i + 1} is wrong\n${"why and how ".repeat(100)}end ${i + 1}`,
    ).join("\n\n");
    const t = stored(make(long));
    expect(t.parts).toHaveLength(12);
    expect(t.parts!.map((p) => p.text).join("\n\n")).toBe(long);
    // and the model gets one of them, and of the rest a line at most
    expect(renderBrief(t).length).toBeLessThan(4_500);
  });
});
