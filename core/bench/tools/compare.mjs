/**
 * Two versions next to each other, from the files that `bench.mjs --keep` has written:
 *
 *   node bench/tools/compare.mjs before.jsonl after.jsonl
 *
 * Run the two in turns (one process of each, then again), on a machine that does nothing else. A row is
 * only marked when the two ranges do not touch: everything else is noise until more runs say otherwise.
 */
import * as fs from "node:fs";

const load = (f) =>
  fs
    .readFileSync(f, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
const [before, after] = process.argv.slice(2, 4).map(load);
const q = (l, p) => {
  const s = [...l].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
};
const f = (n) => (n < 10 ? n.toFixed(1) : Math.round(n).toString());
const range = (l) =>
  `${f(q(l, 0.5))} (${f(Math.min(...l))}–${f(Math.max(...l))})`;
const apart = (a, b) =>
  Math.max(...b) < Math.min(...a)
    ? "faster"
    : Math.min(...b) > Math.max(...a)
      ? "SLOWER"
      : "";

for (const mode of new Set(before.map((r) => r.mode))) {
  const of = (l) => l.filter((r) => r.mode === mode);
  const [b, a] = [of(before), of(after)];
  console.log(
    `\n${mode}: ${b.length} processes before, ${a.length} after; ms, median (range)\n| case | cold, before | cold, after | | warm, before | warm, after | | warm P95, before | after |\n|---|---|---|---|---|---|---|---|---|`,
  );
  for (const c of b[0].out) {
    const cold = (l) => l.map((r) => r.out.find((x) => x.name === c.name).cold);
    // one number for each process: its calls are not independent of each other
    const each = (l) =>
      l.map((r) => q(r.out.find((x) => x.name === c.name).warm, 0.5));
    const all = (l) =>
      l.flatMap((r) => r.out.find((x) => x.name === c.name).warm);
    console.log(
      `| ${c.name} | ${range(cold(b))} | ${range(cold(a))} | ${apart(cold(b), cold(a))} | ${range(each(b))} | ${range(each(a))} | ${apart(each(b), each(a))} | ${f(q(all(b), 0.95))} | ${f(q(all(a), 0.95))} |`,
    );
  }
  const mb = (l, k) => range(l.map((r) => r[k] / 1e6));
  console.log(
    `\nMemory after all of it, MB: heap ${mb(b, "heap")} before, ${mb(a, "heap")} after; resident ${mb(b, "rss")} before, ${mb(a, "rss")} after.`,
  );
}
