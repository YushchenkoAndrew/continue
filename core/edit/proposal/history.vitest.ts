import { describe, expect, it } from "vitest";

import { EditHistory, MAX_ENTRIES, clip, findRepeatSites } from "./history";

const entry = (n: number) => ({
  id: `e${n}`,
  uri: n % 2 ? "file:///a" : "file:///b",
  kind: "replace-range" as const,
  group: `g${n}`,
  status: "applied" as const,
  changes: [
    {
      line: 0,
      offset: 0,
      ctxBefore: "",
      ctxAfter: "",
      before: "a",
      after: "b",
    },
  ],
});

describe("EditHistory", () => {
  it("lists newest first, filters by file and is bounded", () => {
    const h = new EditHistory();
    for (let i = 0; i < MAX_ENTRIES + 10; i++) h.add(entry(i));
    expect(h.list().length).toBe(MAX_ENTRIES);
    expect(h.list()[0].id).toBe(`e${MAX_ENTRIES + 9}`);
    expect(
      h.list({ uri: "file:///a" }).every((e) => e.uri === "file:///a"),
    ).toBe(true);
  });
  it("marks entries and notifies", () => {
    const h = new EditHistory();
    let n = 0;
    h.onChange(() => n++);
    h.add(entry(1));
    h.mark("e1", "reverted", "by user");
    expect(h.get("e1")).toMatchObject({ status: "reverted", note: "by user" });
    expect(n).toBe(2);
  });
  it("clips long text and finds repeat sites", () => {
    expect(clip("x".repeat(30_000))).toMatchObject({ truncated: true });
    expect(clip("short")).toEqual({ text: "short", truncated: false });
    expect(findRepeatSites("foo(a); foo(a); bar; foo(a);", "foo(a)")).toEqual([
      0, 8, 21,
    ]);
    expect(findRepeatSites("abc", "a")).toEqual([]);
  });
});
