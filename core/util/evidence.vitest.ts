import { describe, expect, it } from "vitest";

import { formatNumberedLines } from "../tools/implementations/readBudget";
import {
  comparedWith,
  CallContext,
  EvidenceRegistry,
  operationKey,
  scopeOf,
  stillHolds,
  summarizeResult,
  versionKey,
} from "./evidence";

const ctx = (
  more: Partial<CallContext & { ref: string; repo: string }> = {},
) => ({
  epoch: "m1",
  callId: "c1",
  ref: "E1",
  watched: true,
  now: 1000,
  ...more,
});
/** The results are not in the conversation any more. */
const gone = { visible: () => false };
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
    // HEAD, a commit by its hash, and what depends on branches are different things
    for (const args of [{}, { rev: "HEAD" }, { rev: "HEAD~1" }])
      expect(scopeOf("git_show", args)).toBe("git-head");
    expect(scopeOf("git_show", { rev: "0123456789" })).toBe("git-object");
    expect(scopeOf("git_show", { rev: "main" })).toBe("git-history");
    expect(scopeOf("git_log", { all_branches: true })).toBe("git-history");
    for (const tool of ["run_terminal_command", "run_tests", "some_mcp_tool"])
      expect(scopeOf(tool, {})).toBeUndefined();
  });
});

describe("what a change invalidates", () => {
  const found = {
    tool: "grep_search",
    args: { query: "output" },
    items: search("./src/a.ts\n  output: x"),
  };
  const holds = (files: { path: string; text?: string }[]) =>
    stillHolds(found, { files, structure: false });

  it("a search only where it found something or would now", () => {
    expect(holds([{ path: "file:///w/README.md", text: "hello" }])).toBe(true);
    expect(holds([{ path: "file:///w/src/a.ts", text: "nothing" }])).toBe(
      false,
    );
    expect(
      holds([{ path: "file:///w/new.ts", text: "const Output = 1" }]),
    ).toBe(false);
    expect(holds([{ path: "file:///w/gone.ts" }])).toBe(true);
  });

  it("a listing when files came or went; references whenever code changed", () => {
    const listing = { tool: "ls", args: {}, items: search("a.ts") };
    expect(stillHolds(listing, { files: [], structure: false })).toBe(true);
    expect(stillHolds(listing, { files: [], structure: true })).toBe(false);
    expect(
      stillHolds(
        { ...found, tool: "find_references" },
        { files: [], structure: false },
      ),
    ).toBe(false);
  });

  it("Git results by the repository they are from", () => {
    const repo = (root: string, commit: string) => ({
      root,
      commit,
      head: `${commit}|refs`,
      index: "i",
    });
    const v = (b: string) => ({
      workspace: 1,
      gitHead: "",
      gitIndex: "",
      watched: true,
      repos: [repo("/a", "1"), repo("/b", b)],
    });
    const key = (b: string, root?: string) =>
      versionKey("git-head", v(b), undefined, root);
    expect(key("1", "/a")).toBe(key("2", "/a"));
    expect(key("1", "/b")).not.toBe(key("2", "/b"));
    expect(key("1")).not.toBe(key("2"));
  });
});

describe("EvidenceRegistry", () => {
  it("runs once, then points at the result, and hands it back when it is not there any more", () => {
    const r = new EvidenceRegistry();
    const args = { query: "output" };
    const out = search("./src/a.ts\n  output: x");
    expect(r.decide("grep_search", args, "w:1", ctx()).action).toBe("run");
    r.record("grep_search", args, "w:1", out, ctx());
    for (const times of [1, 2])
      expect(r.decide("grep_search", args, "w:1", ctx())).toMatchObject({
        action: "visible",
        ref: "E1",
        times,
        summary: '"output": in 1 file: src/a.ts',
      });
    expect(
      r.decide("grep_search", args, "w:1", ctx({ callId: "c2", ...gone })),
    ).toMatchObject({ action: "reuse", ref: "E1", items: out });
    // from now on the second call holds it
    expect(
      r.decide(
        "grep_search",
        args,
        "w:1",
        ctx({ visible: (id) => id === "c2" }),
      ).action,
    ).toBe("visible");
    expect(r.byRef("e1")?.items).toBe(out);
  });

  it("a changed version, a wish for a fresh look, or an unwatched old result runs again", () => {
    const r = new EvidenceRegistry();
    const args = { query: "output" };
    const put = () =>
      r.record("grep_search", args, "w:1", search("x y z"), ctx());
    put();
    expect(r.decide("grep_search", args, "w:2", ctx())).toMatchObject({
      action: "run",
      was: { ref: "E1", because: "changed" },
    });
    put();
    expect(
      r.decide("grep_search", args, "w:1", ctx({ freshSince: 2000 })).action,
    ).toBe("run");
    put();
    const later = ctx({ now: 1000 + 61_000 });
    expect(r.decide("grep_search", args, "w:1", later).action).toBe("visible");
    put();
    expect(
      r.decide("grep_search", args, "w:1", { ...later, watched: false }).action,
    ).toBe("run");
  });

  it("a search for more words is answered from the complete result for fewer", () => {
    const r = new EvidenceRegistry();
    const out = search(
      "./src/a.ts\n  output answer: x\n--\n  output: y\n./src/b.ts\n  output: z",
    );
    r.record("grep_search", { query: "output" }, "w:1", out, ctx());
    const ask = (query: string, version = "w:1") =>
      r.decide("grep_search", { query }, version, ctx({ callId: "c2" })) as any;
    expect(ask("output answer")).toMatchObject({ action: "reuse", ref: "E1" });
    expect(ask("output answer").items[0].content).toBe(
      '"output answer", picked out of the complete result for "output": 1 match in 1 file.\n./src/a.ts\n  output answer: x',
    );
    expect(ask("the output").items[0].content).toContain("no results");
    // not from a pattern, not for another state of the files, not from a result that was cut
    expect(ask("output.*answer").action).toBe("run");
    expect(ask("output answer", "w:2").action).toBe("run");
    r.record(
      "grep_search",
      { query: "output" },
      "w:1",
      [...out, ...search("The above search results were truncated")],
      ctx(),
    );
    expect(ask("output answer").action).toBe("run");
  });

  it("the same commit by another name, a complete list by another limit", () => {
    const r = new EvidenceRegistry();
    const hash = "0123456789abcdef0123456789abcdef01234567";
    r.record(
      "git_show",
      { rev: "HEAD" },
      `c:/w@${hash}`,
      search(`repo: api at /w\ncommit ${hash}\nsubject: fix`),
      ctx(),
    );
    const show = (args: object) =>
      r.decide("git_show", args, "o", ctx()).action;
    expect(show({ rev: hash.slice(0, 10) })).toBe("visible");
    expect(show({ rev: hash, patch: true })).toBe("run");
    expect(show({ rev: "ffffffffff" })).toBe("run");
    const log = (more: string) =>
      search(`repo: api at /w\n0123456789 2026 A | fix\nshowing 1-1; ${more}`);
    r.record("git_log", { limit: 5 }, "c:1", log("end of results"), ctx());
    expect(r.decide("git_log", {}, "c:1", ctx()).action).toBe("visible");
    r.record("git_log", { limit: 5 }, "c:1", log("more available"), ctx());
    expect(r.decide("git_log", {}, "c:1", ctx()).action).toBe("run");
  });

  it("a result that cannot answer later calls can still be had by its id", () => {
    const r = new EvidenceRegistry();
    const args = { command: "ls" };
    r.record("run_terminal_command", args, undefined, search("a b"), ctx());
    expect(r.get("run_terminal_command", args)).toBeUndefined();
    expect(r.byRef("E1")?.items).toEqual(search("a b"));
  });

  it("answers a range covered by earlier reads, in the form read_file has", () => {
    const r = new EvidenceRegistry();
    r.record("read_file", read(1, 60), "f:1", lines(1, 60, 200), ctx());
    r.record("read_file", read(61, 100), "f:1", lines(61, 100, 200), ctx());
    const d = r.decide("read_file", read(40, 80), "f:1", ctx());
    expect(d).toMatchObject({ action: "visible" });
    expect((d as any).items).toEqual(lines(40, 80, 200));
    // half of it is not in the conversation any more: all of it is given back
    r.record(
      "read_file",
      read(81, 100),
      "f:1",
      lines(81, 100, 200),
      ctx({ callId: "c2" }),
    );
    expect(
      r.decide(
        "read_file",
        read(70, 90),
        "f:1",
        ctx({ callId: "c3", visible: (id) => id !== "c1" }),
      ),
    ).toMatchObject({ action: "reuse", items: lines(70, 90, 200) });
  });

  it("reads only the missing part of an overlapping range", () => {
    const r = new EvidenceRegistry();
    r.record("read_file", read(1, 100), "f:1", lines(1, 100, 300), ctx());
    expect(r.decide("read_file", read(50, 150), "f:1", ctx())).toEqual({
      action: "narrow",
      startLine: 101,
      endLine: 150,
      known: [50, 100],
      ref: "E1",
    });
    // what the model cannot see any more is not left out
    expect(r.decide("read_file", read(50, 150), "f:1", ctx(gone)).action).toBe(
      "run",
    );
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
      "visible",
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
      ["f:1", ctx(gone), block],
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

describe("comparedWith", () => {
  const block = (f: string, n = 1) =>
    `./${f}\n${n}: const answer = "${"x".repeat(400)}";\n`;
  const all = ["a.ts", "b.ts", "c.ts", "d.ts"];
  const before = `"answer": 4 matches in 4 files\n${all.map((f) => block(f)).join("\n")}`;

  it("names what is as before, what is gone and shows what is different", () => {
    const after = `"answer": 4 matches in 4 files\n${[block("a.ts"), block("b.ts"), block("c.ts"), block("e.ts", 7)].join("\n")}`;
    const text = comparedWith(before, after, "E3")!;
    expect(text).toContain("as in E3: a.ts, b.ts, c.ts");
    expect(text).toContain("no longer in it: d.ts");
    expect(text).toContain("./e.ts\n7: const answer");
    expect(text.length).toBeLessThan(after.length / 2);
  });

  it("a line that moved is different, and little that is the same is not worth it", () => {
    const moved = `head\n${all.map((f) => block(f, 2)).join("\n")}`;
    expect(comparedWith(before, moved, "E3")).toBeUndefined();
    expect(comparedWith("./a.ts\n1: x", "./a.ts\n1: x", "E3")).toBeUndefined();
    expect(
      comparedWith(before, "The search returned no results.", "E3"),
    ).toBeUndefined();
  });
});
