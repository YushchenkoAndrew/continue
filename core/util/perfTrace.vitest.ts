import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatPerfCsv,
  formatPerfReport,
  modelMs,
  overheadMs,
  perf,
  summarizeTrace,
  toolWallMs,
  unionMs,
} from "./perfTrace";

beforeEach(() => {
  perf.reset();
  vi.useFakeTimers({ toFake: ["performance", "Date", "setTimeout"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
});
afterEach(() => vi.useRealTimers());

describe("perfTrace", () => {
  it("accumulates stages and counters per request and finishes into a ring buffer", () => {
    const id = perf.begin("s1");
    perf.stage("s1", "prep", 10);
    perf.stage("s1", "prep", 30);
    perf.stage("s1", "ttft", 500);
    perf.stage("s1", "generate", 1500);
    perf.count("s1", "llmRequests");
    perf.count("s1", "toolCalls", 3);
    perf.tool("s1", "read_file", 40);
    const t = perf.end("s1")!;
    expect(t.id).toBe(id);
    expect(t.stages.prep).toEqual({ ms: 40, n: 2, max: 30 });
    expect(t.counters.toolCalls).toBe(3);
    expect(modelMs(t)).toBe(2000);
    // overhead is what is left of the wall-clock total, not the sum of stages
    expect(t.totalMs).toBe(0);
    expect(overheadMs(t)).toBe(0);
    expect(perf.last("s1")).toBe(t);
    expect(perf.last("other")).toBeUndefined();
  });

  it("ignores records when no trace is open and never throws", () => {
    perf.stage("none", "prep", 5);
    perf.count("none", "llmRequests");
    perf.fileRead("none", "file:///a");
    expect(perf.end("none")).toBeUndefined();
  });

  it("counts repeated file reads without keeping file names", () => {
    perf.begin("s");
    perf.fileRead("s", "file:///a/secret-name.ts");
    perf.fileRead("s", "file:///a/secret-name.ts");
    perf.fileRead("s", "file:///b.ts");
    const t = perf.end("s")!;
    expect(t.counters.fileReads).toBe(3);
    expect(t.counters.repeatedFileReads).toBe(1);
    expect(JSON.stringify(t)).not.toContain("secret-name");
  });

  it("begin closes a trace left open; ensure reuses the open one", () => {
    const a = perf.begin("s");
    expect(perf.ensure("s")).toBe(a);
    const b = perf.begin("s");
    expect(b).not.toBe(a);
    expect(perf.all()).toHaveLength(1);
  });

  it("keeps only the newest 20 traces", () => {
    for (let i = 0; i < 25; i++) {
      perf.begin("s");
      perf.end("s");
    }
    expect(perf.all()).toHaveLength(20);
  });

  it("time() records the stage even when the function throws", async () => {
    perf.begin("s");
    await expect(
      perf.time("s", "tool", async () => {
        throw new Error("x");
      }),
    ).rejects.toThrow("x");
    expect(perf.end("s")!.stages.tool?.n).toBe(1);
  });

  it("formats a compact summary", () => {
    perf.begin("s");
    perf.stage("s", "ttft", 100);
    perf.count("s", "llmRequests", 2);
    perf.tool("s", "grep_search", 70);
    const t = perf.end("s")!;
    const s = summarizeTrace(t);
    expect(s.headline).toContain("2 LLM req");
    expect(s.lines.join("\n")).toContain("model first token");
    expect(s.lines.join("\n")).toContain("grep_search x1");
    expect(formatPerfReport([t])).toContain(t.id);
  });
});

describe("wall-clock versus cumulative time", () => {
  it("merges overlapping intervals", () => {
    expect(unionMs([])).toBe(0);
    expect(unionMs([[0, 100]])).toBe(100);
    expect(
      unionMs([
        [0, 100],
        [10, 110],
        [200, 250],
      ]),
    ).toBe(160);
    expect(
      unionMs([
        [50, 60],
        [0, 100],
      ]),
    ).toBe(100);
  });

  it("parallel tools count once on the clock and in full in the cumulative sum", () => {
    perf.begin("s");
    const t0 = performance.now();
    perf.stage("s", "tool", 100);
    perf.span("s", "tool", t0, t0 + 100);
    perf.stage("s", "tool", 100);
    perf.span("s", "tool", t0 + 10, t0 + 110);
    perf.stage("s", "tool", 50);
    perf.span("s", "tool", t0 + 200, t0 + 250);
    vi.advanceTimersByTime(400);
    const t = perf.end("s")!;
    expect(t.stages.tool?.ms).toBe(250); // cumulative
    expect(toolWallMs(t)).toBe(160); // on the clock
    expect(summarizeTrace(t).lines.join("\n")).toContain("ran in parallel");
  });

  it("extension overhead is the rest of the wall-clock total after model and tools", () => {
    perf.begin("s");
    perf.stage("s", "ttft", 100);
    perf.stage("s", "generate", 300);
    const t0 = performance.now();
    perf.span("s", "tool", t0, t0 + 200);
    perf.span("s", "tool", t0 + 50, t0 + 150); // inside the first: adds nothing
    vi.advanceTimersByTime(1000);
    const t = perf.end("s")!;
    expect(t.totalMs).toBe(1000);
    expect(modelMs(t)).toBe(400);
    expect(toolWallMs(t)).toBe(200);
    expect(overheadMs(t)).toBe(400);
  });
});

describe("ipc, step gaps, segments, edits", () => {
  it("counts IPC calls per message type, with wall-clock and cumulative time", () => {
    perf.begin("s");
    perf.ipcCall("readFile", 0, 10);
    perf.ipcCall("readFile", 5, 15); // overlaps
    perf.ipcCall("fileExists", 100, 104);
    vi.advanceTimersByTime(200);
    const t = perf.end("s")!;
    expect(t.counters.ipcCalls).toBe(3);
    expect(t.ipc.readFile).toEqual({ n: 2, ms: 20 });
    expect(t.ipc.fileExists).toEqual({ n: 1, ms: 4 });
    expect(t.walls.ipc).toBe(19); // 15 (merged) + 4
    const text = summarizeTrace(t).lines.join("\n");
    expect(text).toContain("IPC 3 calls");
    expect(text).toContain("readFile x2");
  });

  it("ignores IPC when no request is being traced", () => {
    expect(() => perf.ipcCall("readFile", 0, 1)).not.toThrow();
  });

  it("measures the time between two model steps", () => {
    perf.begin("s");
    perf.stepStart("s"); // first step: nothing to measure
    perf.stepEnd("s");
    vi.advanceTimersByTime(30);
    perf.stepStart("s");
    const t = perf.end("s")!;
    expect(t.stages.betweenSteps).toEqual({ ms: 30, n: 1, max: 30 });
  });

  it("a request that stops for you ends; your answer starts the next segment of the same turn", () => {
    const id = perf.begin("s");
    perf.count("s", "llmRequests");
    vi.advanceTimersByTime(100);
    const a = perf.end("s")!;
    expect(a.segment).toBe(1);
    expect(a.turnId).toBe(id);
    expect(a.waitedForUserMs).toBeUndefined();

    vi.advanceTimersByTime(5000); // you read the diff
    perf.ensure("s");
    vi.advanceTimersByTime(40);
    const b = perf.end("s")!;
    expect(b.segment).toBe(2);
    expect(b.turnId).toBe(id);
    expect(b.waitedForUserMs).toBe(5000);
    expect(b.totalMs).toBe(40); // the 5 s are not part of it

    perf.begin("s"); // a new message starts a new turn
    const c = perf.end("s")!;
    expect(c.segment).toBe(1);
    expect(c.turnId).not.toBe(id);
  });

  it("an edit's build time is recorded in the current segment, or carried to the next one", () => {
    perf.begin("s");
    perf.markEdit("tc1");
    vi.advanceTimersByTime(70);
    perf.editReady("s", "tc1"); // trace open
    expect(perf.end("s")!.stages.apply?.ms).toBe(70);

    perf.markEdit("tc2");
    vi.advanceTimersByTime(90);
    perf.editReady("s", "tc2"); // no trace open: the agent is waiting for you
    perf.ensure("s");
    const next = perf.end("s")!;
    expect(next.carried?.apply).toBe(90);
    expect(next.stages.apply).toBeUndefined();
    expect(summarizeTrace(next).lines.join("\n")).toContain(
      "edit ready in the editor",
    );
  });

  it("the CSV has one fixed-unit row per request and no content", () => {
    perf.begin("s");
    perf.stage("s", "ttft", 120);
    perf.stage("s", "generate", 880);
    perf.count("s", "llmRequests", 2);
    perf.tool("s", "read_file", 10);
    vi.advanceTimersByTime(1500);
    perf.end("s");
    const csv = formatPerfCsv(perf.all()).split("\n");
    expect(csv).toHaveLength(2);
    const head = csv[0].split(",");
    const row = csv[1].split(",");
    expect(row).toHaveLength(head.length);
    const get = (k: string) => row[head.indexOf(k)];
    expect(get("totalMs")).toBe("1500");
    expect(get("modelMs")).toBe("1000");
    expect(get("ttftMs")).toBe("120");
    expect(get("llmRequests")).toBe("2");
    expect(csv.join("\n")).not.toContain("read_file");
  });
});
