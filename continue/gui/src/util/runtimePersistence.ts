import { RuntimeState, markInterrupted } from "core/util/runtimeState";
import { IIdeMessenger } from "../context/IdeMessenger";
import { installRuntime, onRuntimeChange, peekRuntime } from "./agentRuntime";

/**
 * Saves the Agent Runtime State next to the session file (`<id>.runtime.json`, through core) and
 * restores it when a session is loaded.
 *
 * The session file itself is only written when a whole agent turn has ended, so a reload or a
 * crash in the middle of a turn loses that turn's history. The runtime state is small and is
 * written as it changes (at most every SAVE_DELAY_MS while it is `running`, and at once when the
 * task stops running), so it survives exactly the case the session file does not.
 */

const SAVE_DELAY_MS = 500;

let messenger: IIdeMessenger | undefined;
let unsubscribe: (() => void) | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
const dirty = new Map<string, RuntimeState>();

function flush() {
  if (timer) {
    clearTimeout(timer);
    timer = undefined;
  }
  if (!messenger) return;
  for (const [sessionId, state] of dirty) {
    try {
      messenger.post("history/saveRuntime", { sessionId, state });
    } catch (e) {
      console.warn("Could not save the agent runtime state", e);
    }
  }
  dirty.clear();
}

/** Called once, when the store is created. */
export function initRuntimePersistence(ideMessenger: IIdeMessenger) {
  messenger = ideMessenger;
  unsubscribe?.();
  unsubscribe = onRuntimeChange((rt) => {
    if (!rt.taskId) return; // nothing worth saving yet
    dirty.set(rt.sessionId, rt);
    if (rt.status !== "running") {
      flush(); // a task that stopped running is saved at once
    } else if (!timer) {
      timer = setTimeout(flush, SAVE_DELAY_MS);
    }
  });
}

function isRuntimeState(
  value: unknown,
  sessionId: string,
): value is RuntimeState {
  const v = value as RuntimeState | undefined;
  return (
    !!v &&
    v.v === 1 &&
    v.sessionId === sessionId &&
    Array.isArray(v.ops) &&
    Array.isArray(v.files) &&
    Array.isArray(v.edits)
  );
}

/**
 * Called when a session is loaded. Whatever was running when the state was saved is no longer
 * running: operations become `interrupted` (a background one `unverified`), and nothing is
 * resumed or repeated. The user decides whether to continue; the next request then carries a
 * short recovery note.
 *
 * A state that is already live in this window always wins (loadSession is also used to refresh
 * the current session after a manual compaction).
 */
export async function restoreRuntime(
  ideMessenger: IIdeMessenger,
  sessionId: string,
): Promise<void> {
  if (!sessionId || peekRuntime(sessionId)) return;
  try {
    const res = await ideMessenger.request("history/loadRuntime", {
      sessionId,
    });
    if (res.status !== "success" || !isRuntimeState(res.content, sessionId))
      return;
    const rt = res.content;
    markInterrupted(rt, Date.now(), true);
    installRuntime(rt);
  } catch (e) {
    console.warn("Could not restore the agent runtime state", e);
  }
}
