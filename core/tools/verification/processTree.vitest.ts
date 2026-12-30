import { expect, it } from "vitest";
import { descendantsOf } from "./processTree";

it("everything below a process, and nothing beside it", () => {
  const parents = new Map([
    [10, 1],
    [11, 10],
    [12, 11],
    [13, 10],
    [20, 1],
    [21, 20],
  ]);
  expect(descendantsOf(10, parents).sort()).toEqual([11, 12, 13]);
  expect(descendantsOf(12, parents)).toEqual([]);
  expect(descendantsOf(99, parents)).toEqual([]);
});

it("finds real ones", () => {
  // this process has been started by one that is running
  expect(descendantsOf(process.ppid)).toContain(process.pid);
});
