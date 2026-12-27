#!/usr/bin/env node
// Compares CSV files produced by `__continuePerf("csv")` (see BENCHMARK.md).
//
//   node scripts/perf-compare.mjs before.csv after.csv [more.csv ...]
//
// A turn can consist of several rows (segments: the agent stopped for your approval and went on),
// so rows are first summed per turn; then the median over the turns of one file is shown. Put the
// repeated runs of one condition into one file (paste the CSVs one after the other; repeated header
// lines are ignored). The first file is the reference; the other columns show the change.
import { readFileSync } from "node:fs";

const files = process.argv.slice(2);
if (files.length < 1) {
  console.error("usage: perf-compare.mjs a.csv [b.csv ...]");
  process.exit(2);
}

const SHOW = [
  "totalMs",
  "modelMs",
  "ttftMs",
  "generateMs",
  "toolWallMs",
  "extensionMs",
  "betweenStepsMs",
  "toolResultMs",
  "applyMs",
  "persistMs",
  "ipcWallMs",
  "llmRequests",
  "toolCalls",
  "ipcCalls",
  "repeatedFileReads",
  "promptChars",
  "retries",
  "cancellations",
];

function load(file) {
  const lines = readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim());
  let header = null;
  const turns = new Map();
  for (const line of lines) {
    const cells = line.split(",");
    if (cells[0] === "id") {
      header = cells;
      continue;
    }
    if (!header)
      throw new Error(`${file}: no header line (id,turn,...) before data`);
    const row = Object.fromEntries(header.map((h, i) => [h, cells[i]]));
    const key = row.turn;
    const acc = turns.get(key) ?? {};
    for (const h of header) {
      if (h === "id" || h === "turn" || h === "segment") continue;
      acc[h] = (acc[h] ?? 0) + Number(row[h] || 0);
    }
    acc.segments = (acc.segments ?? 0) + 1;
    turns.set(key, acc);
  }
  return [...turns.values()];
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return NaN;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const data = files.map((f) => ({ file: f, turns: load(f) }));
console.log(
  `turns per file: ${data.map((d) => `${d.file}=${d.turns.length}`).join("  ")}` +
    (data.some((d) => d.turns.length < 3)
      ? "\nwarning: fewer than 3 turns in a file; medians of one or two runs say little"
      : ""),
);
const w = Math.max(...SHOW.map((s) => s.length)) + 2;
console.log(
  "metric".padEnd(w) +
    data
      .map((d, i) => (i === 0 ? "median" : "median  (change)").padStart(20))
      .join(""),
);
for (const col of SHOW) {
  const meds = data.map((d) => median(d.turns.map((t) => t[col] ?? 0)));
  let line = col.padEnd(w);
  meds.forEach((m, i) => {
    const base = meds[0];
    let cell = String(Math.round(m));
    if (i > 0) {
      const pct =
        base === 0
          ? m === 0
            ? "0%"
            : "n/a"
          : `${m >= base ? "+" : ""}${(((m - base) / base) * 100).toFixed(0)}%`;
      cell += `  (${pct})`;
    }
    line += cell.padStart(20);
  });
  console.log(line);
}
console.log(
  "\nnote: modelMs is the same work in every build; if it differs by more than the run-to-run spread the runs were not comparable.",
);
