import { describe, expect, it } from "vitest";

import { detectLoop, failuresOf, searchTerms, OpTrace } from "./loopControl";

const op = (key: string, more: Partial<OpTrace> = {}): OpTrace => ({
  key,
  outcome: "ran",
  progress: false,
  summary: key,
  ...more,
});
const news = (key: string) => op(key, { progress: true });

describe("detectLoop", () => {
  it("search A, search B, search A, search B", () => {
    expect(detectLoop([news("a"), news("b"), op("a"), op("b")])).toMatchObject({
      kind: "cycle",
      length: 4,
    });
  });

  it("read, symbol, read again of a longer cycle", () => {
    const round = [op("read"), op("symbol"), op("git")];
    expect(
      detectLoop([...round.map((o) => news(o.key)), ...round]),
    ).toMatchObject({ kind: "cycle", length: 6 });
  });

  it("different questions that all bring nothing new", () => {
    expect(
      detectLoop([news("x"), op("a"), op("b"), op("c"), op("d")]),
    ).toMatchObject({ kind: "no-progress", length: 4 });
  });

  it("the same failure twice", () => {
    const failed = op("a", { outcome: "failed", error: "no such file" });
    expect(detectLoop([failed, failed])?.kind).toBe("repeated-failure");
    expect(
      detectLoop([failed, op("a", { outcome: "failed", error: "other" })]),
    ).toBeUndefined();
  });

  it("the same calls with new results are work: test, edit, test, edit", () => {
    const work = [news("test"), news("edit"), news("test"), news("edit")];
    expect(detectLoop(work)).toBeUndefined();
    expect(detectLoop([news("a"), op("b"), op("c")])).toBeUndefined();
  });
});

describe("failuresOf", () => {
  const failed = (error: string) => op("a", { outcome: "failed", error });

  it("counts the same failure since the last progress", () => {
    const ops = [failed("bad regex"), news("x"), failed("bad regex")];
    expect(failuresOf(ops, "a")).toBe(1);
    expect(failuresOf([...ops, failed("bad regex")], "a")).toBe(2);
  });

  it("a transient failure may be tried once more", () => {
    const ops = [failed("request timed out"), failed("request timed out")];
    expect(failuresOf(ops, "a")).toBe(1);
  });
});

describe("searchTerms", () => {
  it("is the same for the same words in another order or pattern", () => {
    const same = [
      "output answer",
      "answer output",
      "answer.*output",
      "(output|answer)",
      "\\boutput\\b.*Answer",
      "outputAnswer",
    ];
    expect(new Set(same.map(searchTerms)).size).toBe(1);
    expect(searchTerms("output")).not.toBe(searchTerms("output answer"));
    expect(searchTerms("KIND_1")).not.toBe(searchTerms("KIND_2"));
  });
});
