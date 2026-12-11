import { useEffect, useState } from "react";

/**
 * Elapsed time of a tool call, measured in the GUI from the moment it is first seen running
 * until it is seen finished. It only observes status changes that already happen (no timers
 * run unless a call is in flight, and then only once per second). A call that is already
 * finished when first rendered, for example after reloading a session, has no timing and
 * shows none.
 */
const marks = new Map<string, { start: number; end?: number }>();

export function useToolElapsed(
  toolCallId: string,
  running: boolean,
  finished: boolean,
): number | undefined {
  const [, tick] = useState(0);

  if (running && !marks.has(toolCallId)) {
    marks.set(toolCallId, { start: Date.now() });
  }
  const mark = marks.get(toolCallId);
  if (mark && finished && mark.end === undefined) {
    mark.end = Date.now();
  }

  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [running]);

  if (!mark) return undefined;
  return (mark.end ?? Date.now()) - mark.start;
}

export function formatElapsed(ms: number | undefined): string | undefined {
  if (ms === undefined || ms < 1000) return undefined;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`;
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}
