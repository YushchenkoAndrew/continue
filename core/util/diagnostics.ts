import { categoryOfTool } from "../tools/category";
import type { CoreStats } from "./coreStats";
import {
  modelMs,
  type PerfStage,
  type PerfTrace,
  toolWallMs,
} from "./perfTrace";
import type { CallRecord, Counts } from "./toolHealth";

/**
 * The report "how is it doing" of the settings: which tools were called, how long they took and what
 * became of them, where the time of the requests went, what the caches were good for. Made from names,
 * times and counters that are there anyway (perfTrace.ts, toolHealth.ts, coreStats.ts), when somebody
 * asks for it. It has no way to hold a prompt, an answer, a path, an argument or a result.
 */
export interface DiagnosticsInput {
  version: string;
  at: Date;
  sessions: Record<string, { counts: Counts; calls: CallRecord[] }>;
  traces: PerfTrace[];
  core?: CoreStats;
  /** Of the chat's own window, in MB. */
  chatHeap?: number;
}

export const quantile = (list: number[], q: number): number | undefined => {
  if (list.length === 0) return undefined;
  const s = [...list].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))];
};
const ms = (n: number | undefined) =>
  n === undefined
    ? "–"
    : n >= 10_000
      ? `${(n / 1000).toFixed(1)} s`
      : n >= 1000
        ? `${(n / 1000).toFixed(2)} s`
        : `${n < 10 ? Math.round(n * 10) / 10 : Math.round(n)} ms`;
/** A P95 of a handful of calls is the largest of them; it is not called P95 then. */
const ENOUGH = 20;
const p95 = (list: number[]) =>
  list.length === 0
    ? "–"
    : list.length < ENOUGH
      ? `max ${ms(Math.max(...list))}`
      : ms(quantile(list, 0.95));
const table = (head: string[], rows: (string | number)[][]) => [
  `| ${head.join(" | ")} |`,
  `|${head.map((_, i) => (i === 0 ? "---" : "--:")).join("|")}|`,
  ...rows.map((r) => `| ${r.join(" | ")} |`),
];
const sum = (l: number[]) => l.reduce((a, b) => a + b, 0);

function toolRows(calls: CallRecord[], by: (c: CallRecord) => string) {
  const groups = new Map<string, CallRecord[]>();
  for (const c of calls) {
    const k = by(c);
    groups.set(k, [...(groups.get(k) ?? []), c]);
  }
  return [...groups].map(([name, list]) => {
    const n = (s: CallRecord["status"]) =>
      list.filter((c) => c.status === s).length;
    const times = list.flatMap((c) => (c.ms === undefined ? [] : [c.ms]));
    return {
      total: sum(times),
      row: [
        name,
        list.length,
        n("reused"),
        n("failed"),
        n("refused") + n("rejected"),
        n("cancelled"),
        list.filter((c) => c.category === "timed-out").length,
        ms(quantile(times, 0.5)),
        p95(times),
        ms(sum(times)),
      ],
    };
  });
}
const COLUMNS = [
  "calls",
  "answered without a run",
  "failed",
  "refused",
  "stopped",
  "timed out",
  "median",
  "P95",
  "all together",
];

const STAGES: [string, PerfStage[]][] = [
  ["Preparing the task and its context", ["preprocess"]],
  ["Putting the request together", ["prep"]],
  ["Counting tokens and fitting it", ["compile", "wait"]],
  ["Until the model's first token", ["ttft"]],
  ["The model writes", ["generate"]],
  ["Checks before a tool", ["toolGuard"]],
  ["Tools", ["tool"]],
  ["After a tool", ["toolResult"]],
  ["Showing what arrives", ["reduce"]],
  ["Saving", ["persist"]],
  ["The chat did not react", ["uiBlocked"]],
];

export function diagnosticsReport(d: DiagnosticsInput): string {
  const calls = Object.values(d.sessions).flatMap((s) => s.calls);
  const out: string[] = [
    "# How Continue is doing",
    "",
    `Version ${d.version}, ${d.at.toISOString().slice(0, 16).replace("T", " ")} UTC${d.core ? `, the editor has been open for ${d.core.minutes} minutes` : ""}. Names, times and numbers of this window only: no prompts, answers, code, paths, queries or values.`,
    "",
    "## Tools",
    "",
  ];
  if (calls.length === 0) out.push("No tool was called yet.");
  else {
    const kinds = toolRows(calls, (c) => categoryOfTool(c.tool));
    const tools = toolRows(calls, (c) => c.tool).sort(
      (a, b) => b.total - a.total,
    );
    out.push(
      ...table(
        ["kind", ...COLUMNS],
        kinds.sort((a, b) => b.total - a.total).map((r) => r.row),
      ),
      "",
      "The tools that took most of the time:",
      "",
      ...table(
        ["tool", ...COLUMNS],
        tools.slice(0, 12).map((r) => r.row),
      ),
    );
    const why = new Map<string, number>();
    for (const c of calls)
      if (c.category && c.status !== "done")
        why.set(c.category, (why.get(c.category) ?? 0) + 1);
    if (why.size > 0)
      out.push(
        "",
        `Why calls did not end well: ${[...why]
          .sort((a, b) => b[1] - a[1])
          .map(([k, n]) => `${k} ${n}`)
          .join(", ")}.`,
      );
  }

  out.push("", "## Requests", "");
  if (d.traces.length === 0) out.push("None was finished yet.");
  else {
    // what the user waited for is one turn, also when it stopped for an answer in between
    const turns = new Map<string, PerfTrace[]>();
    for (const t of d.traces)
      turns.set(t.turnId, [...(turns.get(t.turnId) ?? []), t]);
    const of = (f: (t: PerfTrace) => number) =>
      [...turns.values()].map((l) => sum(l.map(f)));
    const total = of((t) => t.totalMs ?? 0);
    const count = (k: keyof PerfTrace["counters"]) =>
      sum(d.traces.map((t) => t.counters[k] ?? 0));
    out.push(
      `The last ${turns.size} tasks: median ${ms(quantile(total, 0.5))}, longest ${ms(Math.max(...total))} (without the time they waited for you). ${count("llmRequests")} requests to the model, ${count("toolCalls")} tool calls, ${count("retries")} retries, ${count("cancellations")} stopped.`,
      "",
      ...table(
        ["where the time went", "all together", "share", "longest at once"],
        [
          ...STAGES.flatMap(([label, stages]) => {
            const s = stages.flatMap((k) =>
              d.traces.flatMap((t) => (t.stages[k] ? [t.stages[k]!] : [])),
            );
            if (s.length === 0) return [];
            const all = sum(s.map((x) => x.ms));
            return [
              [
                label,
                ms(all),
                `${Math.round((all / Math.max(1, sum(total))) * 100)}%`,
                ms(Math.max(...s.map((x) => x.max))),
              ],
            ];
          }),
        ],
      ),
      "",
      `The model ${ms(sum(d.traces.map(modelMs)))}, tools ${ms(sum(d.traces.map(toolWallMs)))} on the clock; parts run next to each other, so the shares can be more than 100% together.`,
    );
    const reads = count("fileReads");
    if (reads > 0)
      out.push(
        `Files read by the chat: ${reads}, of these ${count("repeatedFileReads")} a second time within a task.`,
      );
    const hits = count("cacheHits");
    const misses = count("cacheMisses");
    if (hits + misses > 0)
      out.push(`Results used again: ${hits} of ${hits + misses}.`);
  }

  if (d.core) {
    const { jobs, caches, stops, memory } = d.core;
    const rows = Object.entries(jobs).map(([k, j]) => [
      k,
      j!.n,
      ms(quantile(j!.ms, 0.5)),
      p95(j!.ms),
    ]);
    if (rows.length > 0)
      out.push(
        "",
        "## Searching and indexing",
        "",
        ...table(["job", "times", "median", "P95"], rows),
      );
    const kept = Object.entries(caches).map(([k, c]) => [
      k,
      c!.hits,
      c!.misses,
      `${Math.round((c!.hits / Math.max(1, c!.hits + c!.misses)) * 100)}%`,
    ]);
    if (kept.length > 0)
      out.push(
        "",
        "## What was kept and used again",
        "",
        ...table(["of", "used again", "made", "share"], kept),
      );
    out.push(
      "",
      "## Stop and memory",
      "",
      stops.length > 0
        ? `From Stop to the end of a call: median ${ms(quantile(stops, 0.5))}, longest ${ms(Math.max(...stops))} (${stops.length} calls).`
        : "No running call was stopped.",
      `Extension host: ${memory.resident} MB resident, ${memory.heap} MB heap, ${memory.outside} MB outside of it. Other extensions share this process.${d.chatHeap ? ` Chat: ${d.chatHeap} MB heap.` : ""}`,
    );
  }
  return `${out.join("\n")}\n`;
}
