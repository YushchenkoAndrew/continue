import { describe, expect, it } from "vitest";
import { filesIn, itemsIn, leftOutIn, mentions } from "./taskItems";

const ids = (m: string) => itemsIn(m)?.items.map((i) => i.id);
const REVIEW = `R1. [Blocking] The shared savings getter changes widget totals and zeros the request Gantt — src/v1/project/entities/project.entity.ts:599

The Opportunities Time & Effort widget reads this getter, so it switches from organization-currency savings to savings_project. The request Gantt supplies a synthetic row with only savings, so its existing 12,345 savings example returns 0.

R3. [Blocking] The dashboard adds up different currencies — src/v1/widgets/dashboard.ts:12

Depends on R1. It has the same rounding as R4.

R4: Totals are rounded twice

R6. [Non-blocking] Finance fixtures ignore base-amount overrides when mirroring project amounts — src/v1/project/__tests__/finance.factory.ts:78

For example, createPlan({savings: 12345}) keeps the fixture's default savings_project.`;

describe("the tasks in a message", () => {
  it("are the findings of a review, with the user's ids, places, severity and every word", () => {
    const list = itemsIn(REVIEW)!;
    expect(list.items.map((i) => [i.id, i.severity, i.kind])).toEqual([
      ["R1", "Blocking", "finding"],
      ["R3", "Blocking", "finding"],
      ["R4", undefined, "finding"],
      ["R6", "Non-blocking", "finding"],
    ]);
    expect(list.items[0].title).toBe(
      "The shared savings getter changes widget totals and zeros the request Gantt",
    );
    expect(list.items[0].files).toEqual([
      { path: "src/v1/project/entities/project.entity.ts", line: 599 },
    ]);
    expect(list.items[3].files[0].line).toBe(78);
    // nothing of the message is lost: put together again it is the message
    expect(list.items.map((i) => i.text).join("\n\n")).toBe(REVIEW);
  });

  it("have the dependencies the user names; a mention is only a mention, and nothing is made up", () => {
    const [r1, r3, r4, r6] = itemsIn(REVIEW)!.items;
    expect(r3.after).toEqual([
      { id: "R1", sure: true },
      { id: "R4", sure: false },
    ]);
    expect([r1.after, r4.after, r6.after]).toEqual([[], [], []]);
  });

  it.each([
    ["R2 needs R1 and R3", "R2", ["R1", "R3"]],
    ["This can only be tested after R1.", "R2", ["R1"]],
    ["Blocked by R1, R3", "R2", ["R1", "R3"]],
    ["Once R3 is merged it is easy", "R2", ["R3"]],
  ])("%s", (text, id, wants) => {
    const list = itemsIn(
      `R1: a is wrong\nR2: b is wrong\n${text}\nR3: c fails`,
    )!;
    expect(
      list.items
        .find((i) => i.id === id)!
        .after.filter((d) => d.sure)
        .map((d) => d.id),
    ).toEqual(wants);
  });

  it("the other direction counts for the other one", () => {
    const list = itemsIn(
      "R1: a is wrong. This blocks R2.\nR2: b is wrong\nR3: c has to be done before R1",
    )!;
    expect(list.items.map((i) => [i.id, i.after])).toEqual([
      ["R1", [{ id: "R3", sure: true }]],
      ["R2", [{ id: "R1", sure: true }]],
      ["R3", []],
    ]);
  });

  it("two tasks with the same file do not depend on each other", () => {
    const list = itemsIn(
      "R1: a is wrong in src/a.ts:3\nR2: b is wrong in src/a.ts:90",
    )!;
    expect(list.items.flatMap((i) => i.after)).toEqual([]);
  });

  it("are found in lists with numbers, dots and headings", () => {
    expect(
      ids(
        "Please fix the following bugs:\n1. The list crashes\n2. Fix the login in src/auth.ts:12\n3. Prices are wrong\n   for VAT",
      ),
    ).toEqual(["#1", "#2", "#3"]);
    expect(
      ids(
        "- Add a dark mode\n- [ ] Add an export after #1\n- [x] Add the menu\n- Remove the old page",
      ),
    ).toEqual(["#1", "#2", "#3"]);
    expect(
      ids("## BUG-1: Total is wrong\ntext\n\n## BUG-2: Menu fails\ntext"),
    ).toEqual(["BUG-1", "BUG-2"]);
    expect(ids("**F1** – a fails\n**F2** – b fails")).toEqual(["F1", "F2"]);
  });

  it("what is said about all of them stands before and after, not in the last one", () => {
    const list = itemsIn(
      "From the review of yesterday.\n\nR1: a is wrong\n\nR2: b is wrong\nIt shows 3.\n\nFix them one after the other in this order and run the tests of each.",
    )!;
    expect(list.intro).toBe("From the review of yesterday.");
    expect(list.outro).toMatch(/^Fix them/);
    expect(list.items[1].text).toBe("R2: b is wrong\nIt shows 3.");
    expect(list.inOrder).toBe(true);
  });

  it.each([
    [
      "the steps of one change",
      "Add an export endpoint:\n- create the DTO\n- add the service method\n- add the controller route",
    ],
    [
      "how to reproduce a bug",
      "The page crashes. Steps to reproduce:\n1. Open the list\n2. Remove an item\n3. Add it again",
    ],
    [
      "criteria",
      "Implement the login. Acceptance criteria:\n- it should show an error\n- it should not reload",
    ],
    ["fields of a form", "Create a user form with\n- name\n- email\n- age"],
    [
      "a question about findings",
      "Explain these to me:\nR1: a is wrong\nR2: b is wrong",
    ],
    [
      "a ticket",
      "SHOP-142 Request details has the wrong output format\n\nGET /requests/:id/details returns the output as a string. Create an e2e test.",
    ],
    ["ids in code", "Fix this:\n```\nR1: x\nR2: y\n```"],
    [
      "numbered things that are no tasks",
      "Line 12: a is wrong\nLine 14: b is wrong",
    ],
    ["a single finding", "R1: the total is wrong"],
  ])("%s stay one task", (_, message) => {
    expect(itemsIn(message)).toBeUndefined();
  });

  it("the same id twice is two tasks", () => {
    expect(ids("R1: a is wrong\nR1: b is wrong\nR2: c is wrong")).toEqual([
      "R1",
      "R1/2",
      "R2",
    ]);
  });

  it("knows which ones the user leaves out", () => {
    const all = ["R1", "R2", "R3"];
    expect(leftOutIn("skip R1 and R3 for now", all)).toEqual(["R1", "R3"]);
    expect(leftOutIn("R2 is not needed any more", all)).toEqual(["R2"]);
    expect(leftOutIn("don't fix R2", all)).toEqual(["R2"]);
    expect(leftOutIn("do R1 first", all)).toEqual([]);
    expect(mentions("what about R10?", "R1")).toBe(false);
  });

  it("files are paths, not addresses, versions or numbers", () => {
    expect(
      filesIn(
        "see https://a.dev/x.ts, version 1.2.3, src/a.ts:4-9, `b.json` and e.g. this",
      ),
    ).toEqual([{ path: "src/a.ts", line: 4 }, { path: "b.json" }]);
  });

  it("takes no time for long text", () => {
    const at = performance.now();
    for (const text of [
      "a.".repeat(25_000),
      `${"R1 and ".repeat(6_000)}`,
      Array.from(
        { length: 40 },
        (_, i) => `R${i}: x is wrong after ${"R1, ".repeat(300)}`,
      ).join("\n"),
      "- ".repeat(20_000),
      `R1: ${"needs the ".repeat(4_000)}\nR2: b`,
    ])
      itemsIn(text);
    expect(performance.now() - at).toBeLessThan(3_000);
  });
});
