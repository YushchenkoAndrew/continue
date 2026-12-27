import { summarizeTrace } from "core/util/perfTrace";
import { perf } from "core/util/perfTrace";
import { useState, useSyncExternalStore } from "react";
import { useAppSelector } from "../redux/hooks";
import { perfPanelEnabled } from "../util/perfObserver";

/**
 * Compact timing breakdown of the last finished request, shown only when enabled with
 * localStorage.setItem("continue.perf", "1"). It shows durations and counters only, never
 * prompts, answers or file contents.
 */
export function PerfBreakdown() {
  const enabled = perfPanelEnabled();
  const sessionId = useAppSelector((s) => s.session.id);
  const isStreaming = useAppSelector((s) => s.session.isStreaming);
  const [open, setOpen] = useState(false);
  useSyncExternalStore(
    (cb) => perf.subscribe(cb),
    () => perf.getVersion(),
  );
  if (!enabled || isStreaming) return null;
  const trace = perf.last(sessionId);
  if (!trace) return null;
  const summary = summarizeTrace(trace);
  return (
    <div
      className="text-description ml-[17px] mr-2 min-w-0 py-1 pl-4 text-[11px]"
      data-testid="perf-breakdown"
    >
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="text-description m-0 max-w-full cursor-pointer truncate border-0 bg-transparent p-0 text-left text-[11px] underline-offset-2 hover:underline"
        title="Timing of the last request (durations and counts only)"
      >
        {open ? "▾" : "▸"} {summary.headline}
      </button>
      {open && (
        <pre className="m-0 mt-1 overflow-x-auto whitespace-pre font-mono text-[11px] leading-snug">
          {summary.lines.join("\n")}
        </pre>
      )}
    </div>
  );
}
