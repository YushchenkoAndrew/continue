import { beforeEach, expect, it } from "vitest";
import { cancelCall, runBounded } from "../tools/running";
import { ContinueErrorReason } from "./errors";
import { coreStats } from "./coreStats";
import { diagnosticsReport, quantile } from "./diagnostics";
import { perf } from "./perfTrace";
import { ToolHealth } from "./toolHealth";

beforeEach(() => {
  coreStats.reset();
  perf.reset();
});
const at = new Date("2026-12-31T12:00:00Z");
const row = (text: string, name: string) =>
  text
    .split("\n")
    .find((l) => l.startsWith(`| ${name} |`))
    ?.split("|")
    .slice(2, -1)
    .map((c) => c.trim());

it("counts, times and ends of the calls, by kind and by tool", () => {
  let now = 0;
  const health = new ToolHealth(() => now);
  const call = (
    id: string,
    tool: string,
    ms: number,
    how: "done" | "failed" | "cancelled" = "done",
  ) => {
    health.asked("s", id, tool, true);
    health.ran("s", id);
    now += ms;
    if (how === "failed") health.because("s", id, "missing");
    health.ended("s", id, how);
  };
  for (let i = 0; i < 25; i++) call(`r${i}`, "read_file", i + 1);
  call("g", "git_log", 300);
  call("f", "read_file", 5, "failed");
  call("c", "grep_search", 2000, "cancelled");
  call("m", "my_company_tool", 10);
  health.asked("s", "x", "read_file", true);
  health.ended("s", "x", "done"); // answered with what was known
  const text = diagnosticsReport({
    version: "1.2.3",
    at,
    sessions: health.all(),
    traces: [],
  });
  expect(row(text, "read")).toEqual([
    "28",
    "1",
    "1",
    "0",
    "1",
    "0",
    "13 ms",
    "25 ms",
    "2.33 s",
  ]);
  expect(row(text, "git")).toEqual([
    "1",
    "0",
    "0",
    "0",
    "0",
    "0",
    "300 ms",
    "max 300 ms",
    "300 ms",
  ]);
  expect(row(text, "your own")?.[0]).toBe("1");
  expect(row(text, "read_file")?.[0]).toBe("27");
  expect(text).toContain("Why calls did not end well: missing 1, cancelled 1.");
  expect(text).toContain("None was finished yet.");
});

it("a task that waited for an answer is one task, and its time is without the waiting", () => {
  perf.begin("s");
  perf.stage("s", "ttft", 100);
  perf.count("s", "llmRequests");
  perf.end("s");
  perf.ensure("s"); // the user has approved something
  perf.stage("s", "tool", 40);
  perf.count("s", "toolCalls");
  perf.end("s");
  const text = diagnosticsReport({
    version: "x",
    at,
    sessions: {},
    traces: perf.all(),
  });
  expect(text).toMatch(
    /The last 1 tasks: .* 1 requests to the model, 1 tool calls, 0 retries, 0 stopped/,
  );
  expect(row(text, "Until the model's first token")?.[0]).toBe("100 ms");
  expect(text).toContain("No tool was called yet.");
});

it("core: jobs, caches, memory, and how long a stopped call went on", async () => {
  coreStats.took("update of the index", 120);
  coreStats.cache("project index", true);
  coreStats.cache("project index", false);
  const c = runBounded("ls", "d1", () => new Promise(() => {}));
  c.catch(() => {});
  cancelCall("d1");
  await expect(c).rejects.toMatchObject({
    reason: ContinueErrorReason.Cancelled,
  });
  const core = coreStats.snapshot();
  expect(core.stops).toHaveLength(1);
  expect(core.stops[0]).toBeLessThan(100);
  expect(core.memory.resident).toBeGreaterThan(10);
  const text = diagnosticsReport({
    version: "x",
    at,
    sessions: {},
    traces: [],
    core,
    chatHeap: 55,
  });
  expect(row(text, "project index")).toEqual(["1", "1", "50%"]);
  expect(row(text, "update of the index")).toEqual([
    "1",
    "120 ms",
    "max 120 ms",
  ]);
  expect(text).toMatch(/From Stop to the end of a call/);
  expect(text).toContain("Chat: 55 MB heap");
});

it("quantiles are values that were measured", () => {
  expect(quantile([], 0.5)).toBeUndefined();
  expect(quantile([3, 1, 2], 0.5)).toBe(2);
  expect(quantile([1, 2, 3, 4], 0.95)).toBe(4);
});
