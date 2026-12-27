/**
 * What the chat model is doing, as seen from the requests made to it. Nothing here asks the
 * server anything: the phases come from requests that are being made anyway.
 */
export type ModelPhase =
  | "waiting" // sent, no output yet: a local server may still be loading the model
  | "streaming"
  | "ok"
  | "error"
  | "cancelled";

export interface ModelActivity {
  model: string;
  apiBase?: string;
  phase: ModelPhase;
  error?: string;
}

type Listener = (activity: ModelActivity) => void;

const listeners = new Set<Listener>();

export function onModelActivity(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function report(activity: ModelActivity) {
  for (const listener of listeners) {
    try {
      listener(activity);
    } catch (e) {
      console.warn("[model activity] listener failed", e);
    }
  }
}

/** Passes `stream` through unchanged and reports its phases. */
export async function* trackModelActivity<T, R>(
  who: { model: string; apiBase?: string },
  signal: AbortSignal,
  stream: AsyncGenerator<T, R>,
): AsyncGenerator<T, R> {
  report({ ...who, phase: "waiting" });
  let started = false;
  let settled = false;
  try {
    let next = await stream.next();
    while (!next.done) {
      if (!started) {
        started = true;
        report({ ...who, phase: "streaming" });
      }
      yield next.value;
      next = await stream.next();
    }
    settled = true;
    report({ ...who, phase: signal.aborted ? "cancelled" : "ok" });
    return next.value;
  } catch (e) {
    settled = true;
    report(
      signal.aborted
        ? { ...who, phase: "cancelled" }
        : {
            ...who,
            phase: "error",
            error: e instanceof Error ? e.message : String(e),
          },
    );
    throw e;
  } finally {
    // the consumer stopped early: the request behind the stream has to be closed too
    if (!settled) {
      report({ ...who, phase: "cancelled" });
      await stream.return(undefined as R);
    }
  }
}

export interface ModelStatusView {
  name: string;
  phase?: ModelPhase;
  tokensPerSecond?: number;
}

/** Status bar text (with VS Code icon codes) and a one-line explanation. */
export function formatModelStatus(view: ModelStatusView): {
  text: string;
  detail: string;
} {
  const speed =
    view.tokensPerSecond !== undefined
      ? ` · ${Math.round(view.tokensPerSecond)} tok/s`
      : "";
  switch (view.phase) {
    case "waiting":
      return {
        text: `$(loading~spin) ${view.name}`,
        detail: "Waiting for the first token (the model may still be loading)",
      };
    case "streaming":
      return { text: `$(sync~spin) ${view.name}`, detail: "Generating" };
    case "error":
      return {
        text: `$(error) ${view.name}`,
        detail: "The last request failed",
      };
    case "ok":
    case "cancelled":
      return {
        text: `$(hubot) ${view.name}${speed}`,
        detail:
          view.phase === "ok"
            ? "Ready: the last request succeeded"
            : "The last request was stopped",
      };
    default:
      return {
        text: `$(hubot) ${view.name}`,
        detail: "No request made yet in this window",
      };
  }
}
