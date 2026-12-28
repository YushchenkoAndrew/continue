import { describe, expect, it } from "vitest";

import { formatNumberedLines } from "../tools/implementations/readBudget";
import {
  CallContext,
  EvidenceRegistry,
  operationKey,
  scopeOf,
  summarizeResult,
} from "./evidence";

const ctx = (more: Partial<CallContext> = {}): CallContext => ({
  epoch: "m1|0",
  watched: true,
  now: 1000,
  ...more,
});
const lines = (from: number, to: number, total: number, path = "src/a.ts") => [
  {
    name: "a.ts",
    description: `${path} (lines ${from}-${to})`,
    content: `${formatNumberedLines(
      Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}`),
      from,
    )}\n[lines ${from}-${to} of ${total}]`,
    uri: { type: "file" as const, value: `file:///w/${path}` },
  },
];
const read = (startLine?: number, endLine?: number) => ({
  filepath: "src/a.ts",
  ...(startLine ? { startLine } : {}),
  ...(endLine ? { endLine } : {}),
});
const search = (content: string) => [
  { name: "Search results", description: "", content },
];

describe("operationKey", () => {
  const same = (tool: string, a: any, b: any) =>
    expect(operationKey(tool, a), JSON.stringify([a, b])).toBe(
      operationKey(tool, b),
    );

  it("is the same for the same question written differently", () => {
    same("grep_search", { query: "output" }, { query: " Output " });
    same("grep_search", { query: "a|b" }, { query: "b|a" });
    same("grep_search", { query: ".*output.*" }, { query: "(output)" });
    same(
      "git_log",
      { limit: 20 },
      { limit: "20", skip: 0, all_branches: false },
    );
    same(
      "read_file",
      { filepath: "./src/a.ts", startLine: 1 },
      { filepath: "src/a.ts" },
    );
    same("read_file", read(5, 9), { endLine: 9, startLine: 5, ...read() });
  });

  it("differs when the question differs", () => {
    for (const [tool, a, b] of [
      ["grep_search", { query: "output" }, { query: "outputFormat" }],
      ["grep_search", { query: "\\S+" }, { query: "\\s+" }],
      ["git_log", { limit: 20 }, { limit: 5 }],
      ["read_file", read(1, 10), read(1, 11)],
    ] as const)
      expect(operationKey(tool, a)).not.toBe(operationKey(tool, b));
  });

  it("only read-only tools with a known dependency are reusable", () => {
    expect(scopeOf("git_diff", {})).toBe("git-tree");
    expect(scopeOf("git_diff", { from: "a", to: "b" })).toBe("git-history");
    for (const tool of ["run_terminal_command", "run_tests", "some_mcp_tool"])
      expect(scopeOf(tool, {})).toBeUndefined();
  });
});

describe("EvidenceRegistry", () => {
  it("runs, answers once from what is known, then refuses", () => {
    const r = new EvidenceRegistry();
    const args = { query: "output" };
    const out = search("./src/a.ts\n  output: x");
    expect(r.decide("grep_search", args, "w:1", ctx()).action).toBe("run");
    r.record("grep_search", args, "w:1", out, ctx());
    expect(r.decide("grep_search", args, "w:1", ctx())).toMatchObject({
      action: "reuse",
      items: out,
    });
    expect(r.decide("grep_search", args, "w:1", ctx())).toMatchObject({
      action: "block",
      summary: '"output": in 1 file: src/a.ts',
    });
    // the model can no longer see it: it is given again
    expect(
      r.decide("grep_search", args, "w:1", ctx({ epoch: "m1|1" })).action,
    ).toBe("reuse");
  });

  it("a changed version, a wish for a fresh look, or an unwatched old result runs again", () => {
    const r = new EvidenceRegistry();
    const args = { query: "output" };
    const put = () =>
      r.record("grep_search", args, "w:1", search("x y z"), ctx());
    put();
    expect(r.decide("grep_search", args, "w:2", ctx()).action).toBe("run");
    put();
    expect(
      r.decide("grep_search", args, "w:1", ctx({ freshSince: 2000 })).action,
    ).toBe("run");
    put();
    const later = ctx({ now: 1000 + 61_000 });
    expect(r.decide("grep_search", args, "w:1", later).action).toBe("reuse");
    put();
    expect(
      r.decide("grep_search", args, "w:1", { ...later, watched: false }).action,
    ).toBe("run");
  });

  it("while going in circles nothing is handed out a second time", () => {
    const r = new EvidenceRegistry();
    r.record("git_log", {}, "h:1", search("repo x\nabc"), ctx());
    expect(r.decide("git_log", {}, "h:1", ctx({ strict: true })).action).toBe(
      "block",
    );
  });

  it("answers a range covered by earlier reads, in the form read_file has", () => {
    const r = new EvidenceRegistry();
    r.record("read_file", read(1, 60), "f:1", lines(1, 60, 200), ctx());
    r.record("read_file", read(61, 100), "f:1", lines(61, 100, 200), ctx());
    const d = r.decide("read_file", read(40, 80), "f:1", ctx());
    expect(d).toMatchObject({ action: "reuse" });
    expect((d as any).items).toEqual(lines(40, 80, 200));
    expect(r.decide("read_file", read(41, 80), "f:1", ctx()).action).toBe(
      "block",
    );
  });

  it("reads only the missing part of an overlapping range", () => {
    const r = new EvidenceRegistry();
    r.record("read_file", read(1, 100), "f:1", lines(1, 100, 300), ctx());
    expect(r.decide("read_file", read(50, 150), "f:1", ctx())).toEqual({
      action: "narrow",
      startLine: 101,
      endLine: 150,
      known: [50, 100],
    });
    // what the model cannot see any more is not left out
    expect(
      r.decide("read_file", read(50, 150), "f:1", ctx({ epoch: "m1|1" }))
        .action,
    ).toBe("run");
    // a changed file is read as asked
    expect(r.decide("read_file", read(50, 150), "f:2", ctx()).action).toBe(
      "run",
    );
  });

  it("a symbol that was read covers its lines", () => {
    const r = new EvidenceRegistry();
    r.record(
      "read_symbol",
      { filepath: "src/a.ts", symbol: "x" },
      "f:1",
      lines(20, 50, 300),
      ctx(),
    );
    expect(r.decide("read_file", read(25, 45), "f:1", ctx()).action).toBe(
      "reuse",
    );
  });

  it("a block read by name leaves out a long stretch that was just read", () => {
    const r = new EvidenceRegistry();
    r.record("read_file", read(1, 100), "f:1", lines(1, 100, 300), ctx());
    const block = lines(20, 160, 300);
    const short = r.withoutShown(read(), "f:1", block, ctx());
    expect(short.left).toBe(80);
    const text = short.items[0].content;
    expect(text).toContain(" 20| line 20");
    expect(text).toContain("[lines 21-100: already returned above, unchanged]");
    expect(text).toContain("101| line 101");
    expect(text).not.toContain("line 50\n");
    // not when it changed, was condensed away, or is short
    for (const [v, c, b] of [
      ["f:2", ctx(), block],
      ["f:1", ctx({ epoch: "m1|1" }), block],
      ["f:1", ctx(), lines(90, 160, 300)],
    ] as const)
      expect(r.withoutShown(read(), v, b, c).left).toBe(0);
  });

  it("tells new results from the same ones in other words", () => {
    const r = new EvidenceRegistry();
    const hit = "./src/a.ts\n  output: x\n./src/b.ts\n  outputFormat: y";
    const rec = (query: string, out: string) =>
      r.record("grep_search", { query }, "w:1", search(out), ctx()).novel;
    expect(rec("output", hit)).toBe(true);
    expect(rec("outputFormat|output", hit)).toBe(false);
    expect(rec("format", `${hit}\n./src/c.ts\n  format: z`)).toBe(true);
    r.forgetNovelty();
    expect(rec("output:", hit)).toBe(true);
  });

  it("summaries carry places and counts, not source", () => {
    expect(summarizeResult("read_file", read(), lines(1, 5, 9))).toBe(
      "src/a.ts lines 1-5 of 9",
    );
    const log =
      "repo: api at /w/api\n(untrusted)\ncommits of branch main, newest first\n0123456789 2026-12-01 Ann | fix: output format\nabcdef0123 2026-12-01 Ann | chore\nshowing 1-2";
    expect(summarizeResult("git_log", {}, search(log))).toBe(
      "2 commits, newest 0123456789 fix: output format",
    );
  });
});
