/**
 * Times a Markdown processing call when a benchmark page (gui/bench) has installed
 * `globalThis.__mdProbe`; otherwise it only calls `fn`.
 */
export function markdownProbe<T>(sourceLength: number, fn: () => T): T {
  const probe = (
    globalThis as {
      __mdProbe?: { parses: number; ms: number; maxMs: number; chars: number };
    }
  ).__mdProbe;
  if (!probe) return fn();
  const t = performance.now();
  try {
    return fn();
  } finally {
    const d = performance.now() - t;
    probe.parses++;
    probe.ms += d;
    probe.maxMs = Math.max(probe.maxMs, d);
    probe.chars += sourceLength;
  }
}
