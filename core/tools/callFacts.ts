/** Notes of the tools about a call that is running, handed over with its result (diagnostics). */
import type { CallFacts } from "../util/toolHealth";

const open = new Map<string, CallFacts>();

export function noteFacts(id: string | undefined, f: CallFacts) {
  if (!id) return;
  const known = open.get(id) ?? {};
  open.set(id, {
    timedOut: known.timedOut || f.timedOut,
    processesEnded: (known.processesEnded ?? 0) + (f.processesEnded ?? 0),
  });
  // a background command has no result that could take them
  if (open.size > 100) open.delete(open.keys().next().value!);
}

export function takeFacts(id: string): CallFacts | undefined {
  const f = open.get(id);
  open.delete(id);
  return f;
}
