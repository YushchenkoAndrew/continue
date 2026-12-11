import type { ChatHistoryItem, IDE } from "core";
import { editedPathsOf } from "core/util/compactionLedger";
import { toolCallSignature } from "core/util/repetitionDetector";
import { isChangeMade } from "./agentPlan";
import { fileFingerprint } from "./staleFileGuard";

/**
 * Small models often repeat an edit that failed, with identical arguments, after re-reading the
 * file: read -> failed edit -> read -> same failed edit. Back-to-back detection misses it because
 * the calls alternate. An edit is deterministic given its arguments and the files it touches, so
 * repeating a failed one is pointless unless something changed in between: a successful change
 * (any tool that is not read-only), or the content of the target files. Changed arguments are
 * never refused.
 */

interface Failure {
  signature: string;
  toolCallId: string;
  files: string;
}

const MAX_PER_SESSION = 20;
const MAX_SESSIONS = 5;
const failures = new Map<string, Failure[]>();

async function filesFingerprint(ide: IDE, paths: string[]): Promise<string> {
  const parts = await Promise.all(
    paths.map(async (p) => (await fileFingerprint(ide, p)) ?? "missing"),
  );
  return parts.join("|");
}

/** Remember a failure of an edit tool (not a refusal made by one of our guards). */
export async function recordFailedEdit(
  ide: IDE,
  sessionId: string,
  toolCallId: string,
  name: string,
  args: unknown,
): Promise<void> {
  const paths = editedPathsOf(name, args);
  if (!paths.length) return;
  try {
    const list = failures.get(sessionId) ?? [];
    list.push({
      signature: toolCallSignature(name, args),
      toolCallId,
      files: await filesFingerprint(ide, paths),
    });
    failures.delete(sessionId); // keep insertion order = recency
    failures.set(sessionId, list.slice(-MAX_PER_SESSION));
    while (failures.size > MAX_SESSIONS) {
      const oldest = failures.keys().next().value;
      if (oldest === undefined) break;
      failures.delete(oldest);
    }
  } catch {
    // best effort: never break a tool call over bookkeeping
  }
}

/** A refusal message when this call repeats an earlier failure with nothing changed since. */
export async function repeatedFailedEditRefusal(
  ide: IDE,
  sessionId: string,
  history: ChatHistoryItem[],
  toolCallId: string,
  name: string,
  args: unknown,
): Promise<string | undefined> {
  const paths = editedPathsOf(name, args);
  if (!paths.length) return undefined;
  try {
    const signature = toolCallSignature(name, args);
    const failed = [...(failures.get(sessionId) ?? [])]
      .reverse()
      .find((f) => f.signature === signature && f.toolCallId !== toolCallId);
    if (!failed) return undefined;

    // Any successful change (edit, terminal command, ...) since that failure: allow a retry.
    const states = history.flatMap((h) => h.toolCallStates ?? []);
    const at = states.findIndex((s) => s.toolCallId === failed.toolCallId);
    if (at < 0 || states.slice(at + 1).some(isChangeMade)) return undefined;

    // The files themselves may have changed too (the user, a formatter).
    if ((await filesFingerprint(ide, paths)) !== failed.files) return undefined;

    return `This exact ${name} call already failed and the target is unchanged since, so it will fail again. Do not repeat it: re-read the exact text or lines you need and change the arguments, use another edit tool, or ask the user.`;
  } catch {
    return undefined;
  }
}
