/**
 * Counts how often a component function runs. Does nothing unless a benchmark page (gui/bench)
 * has installed `globalThis.__renderCounts`; in the extension it is one property read per render.
 */
export function renderProbe(name: string): void {
  const counts = (globalThis as { __renderCounts?: Record<string, number> })
    .__renderCounts;
  if (counts) counts[name] = (counts[name] ?? 0) + 1;
}
