import { formatPerfCsv, formatPerfReport, perf } from "core/util/perfTrace";
import { toolHealth } from "core/util/toolHealth";

/**
 * Starts the main-thread observer and exposes the report for the webview devtools console:
 *   copy(__continuePerf())        readable breakdown of the last 20 requests
 *   copy(__continuePerf("csv"))   one row per request, fixed units (ms), for comparing runs
 *   copy(__continueTools())       what became of the last 200 tool calls of a session: names, ids,
 *                                 times, states and counters, no arguments and no output
 * Long tasks (>50 ms) are the only way to see, in a production build, how much of a request the
 * UI thread spent busy (reducers, Markdown, highlighting, layout). It records durations only.
 */
let started = false;

export function startPerfObserver() {
  if (started) return;
  started = true;
  try {
    if (typeof PerformanceObserver !== "undefined") {
      const obs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) perf.longTask(e.duration);
      });
      obs.observe({ entryTypes: ["longtask"] });
    }
  } catch {
    /* not supported in this webview: the stage simply stays empty */
  }
  (window as unknown as Record<string, unknown>).__continuePerf = (
    format?: string,
  ) =>
    format === "csv" ? formatPerfCsv(perf.all()) : formatPerfReport(perf.all());
  (window as unknown as Record<string, unknown>).__continueTools = () =>
    JSON.stringify(toolHealth.all(), null, 1);
}

const FLAG = "continue.perf";

/** The breakdown under the chat is opt-in: localStorage.setItem("continue.perf", "1"). */
export function perfPanelEnabled(): boolean {
  try {
    return window.localStorage.getItem(FLAG) === "1";
  } catch {
    return false;
  }
}
