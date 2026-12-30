import { expect, it } from "vitest";
import { ContinueErrorReason } from "./errors";
import { categoryOf, renderCounts, ToolHealth } from "./toolHealth";

const at = () => {
  let t = 0;
  const h = new ToolHealth(() => ++t);
  const ask = (id: string, approval: any = "not needed") => {
    h.asked("s", id, "read_file", true);
    h.validated("s", id, approval);
  };
  return { h, ask, counts: () => h.report("s").counts };
};

it("a call has one end, and what comes later changes no number", () => {
  const { h, ask, counts } = at();
  ask("a");
  ask("a");
  h.started("s", "a");
  h.ran("s", "a");
  h.ran("s", "a");
  h.ended("s", "a", "cancelled");
  h.ended("s", "a", "done");
  h.ended("s", "a", "failed");
  expect(counts()).toEqual({
    requested: 1,
    validated: 1,
    executed: 1,
    cancelled: 1,
  });
  expect(h.record("s", "a")).toMatchObject({
    status: "cancelled",
    category: "cancelled",
    ms: 1,
  });
});

it("tells a refusal, a rejection, a failure and a known answer apart", () => {
  const { h, ask, counts } = at();
  for (const id of ["refused", "rejected", "failed", "reused", "diff"]) ask(id);
  h.because("s", "refused", "conflict");
  h.ended("s", "refused", "failed");
  h.ended("s", "rejected", "cancelled", true);
  h.ran("s", "failed");
  h.ended("s", "failed", "failed");
  h.ended("s", "reused", "done");
  h.ran("s", "diff");
  h.ended("s", "diff", "cancelled", true, true); // the diff was shown, and rejected
  expect(h.report("s").calls.map((c) => c.status)).toEqual([
    "refused",
    "rejected",
    "failed",
    "reused",
    "rejected",
  ]);
  expect(counts()).toMatchObject({
    executed: 2,
    refused: 1,
    rejected: 2,
    failed: 1,
    writeConflicts: 1,
  });
});

it("an approval that no longer holds: the call has not run and waits again", () => {
  const { h, ask, counts } = at();
  ask("a", "waiting");
  h.started("s", "a");
  h.ran("s", "a");
  h.asksAgain("s", "a");
  expect(counts()).toMatchObject({ executed: 0, plansInvalidated: 1 });
  h.started("s", "a");
  h.ran("s", "a");
  h.ended("s", "a", "done");
  expect(counts()).toMatchObject({ requested: 1, executed: 1 });
  expect(h.record("s", "a")).toMatchObject({
    status: "done",
    approval: "by hand",
  });
});

it("keeps the last calls and sessions only, and a line names what happened", () => {
  const { h } = at();
  for (let i = 0; i < 500; i++) h.asked("s", `${i}`, "ls");
  expect(h.report("s").calls).toHaveLength(200);
  expect(h.report("s").counts.requested).toBe(500);
  for (let i = 0; i < 50; i++) h.asked(`s${i}`, "a", "ls");
  expect(Object.keys(h.all()).length).toBeLessThanOrEqual(20);
  expect(renderCounts(undefined)).toBeUndefined();
  expect(renderCounts({ requested: 3, failed: 1 })).toBe(
    "Calls: 3 asked for, 1 failed",
  );
});

it("every error reason has a category", () => {
  for (const r of Object.values(ContinueErrorReason))
    expect(categoryOf(r), r).toBeTruthy();
  expect(categoryOf(ContinueErrorReason.MultiEditEditsArrayEmpty)).toBe(
    "invalid-arguments",
  );
  expect(categoryOf(ContinueErrorReason.TimedOut)).toBe("timed-out");
});
