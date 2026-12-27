import { describe, expect, it } from "vitest";
import { samePrefix } from "./historyPrefix";

describe("samePrefix", () => {
  const a = { n: 1 };
  const b = { n: 2 };
  const c = { n: 3 };

  it("is equal while the first items are the same objects, whatever follows", () => {
    expect(samePrefix([a, b], [a, b, c], 2)).toBe(true);
    expect(samePrefix([a, b, c], [a, b, { n: 4 }], 2)).toBe(true);
  });

  it("differs when an item inside the prefix was replaced (the streaming message)", () => {
    expect(samePrefix([a, b], [a, { ...b }], 2)).toBe(false);
  });

  it("differs when the history is shorter than the prefix", () => {
    expect(samePrefix([a], [a, b], 2)).toBe(false);
  });

  it("an empty prefix is always equal", () => {
    expect(samePrefix([a], [b], 0)).toBe(true);
    expect(samePrefix([], [], 0)).toBe(true);
  });
});
