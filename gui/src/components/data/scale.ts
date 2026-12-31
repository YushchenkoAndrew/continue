export { compact, full } from "core/datasets/format";

/** Round numbers for an axis that begins and ends with one. */
export function ticksOf(low: number, high: number, about = 4): number[] {
  if (!(high > low)) high = low + (Math.abs(low) || 1);
  const raw = (high - low) / about;
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((k) => k * p).find((s) => s >= raw)!;
  const out: number[] = [];
  const from = Math.floor(low / step);
  const to = Math.ceil(high / step);
  for (let i = from; i <= to; i++) out.push(Number((i * step).toPrecision(12)));
  return out;
}

/** Which labels fit next to each other: every nth, the last one included where possible. */
export function shownLabels(labels: string[], width: number): Set<number> {
  const longest = Math.max(1, ...labels.map((l) => Math.min(14, l.length)));
  const every = Math.max(
    1,
    Math.ceil((labels.length * (longest * 6 + 10)) / width),
  );
  return new Set(labels.flatMap((_, i) => (i % every === 0 ? [i] : [])));
}
export const clip = (s: string, n = 14) =>
  s.length > n ? `${s.slice(0, n - 1)}…` : s;
