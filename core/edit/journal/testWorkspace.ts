/** An in-memory workspace for the journal tests. */
import { applyResolved } from "../proposal/proposal";
import { PreparedEdit, WorkspacePort } from "../proposal/transaction";

export function memoryWorkspace(initial: Record<string, string> = {}) {
  const files = new Map(Object.entries(initial));
  const state = {
    fail: false,
    dirty: new Set<string>(),
    busy: new Set<string>(),
    /** files reported as typed into between the last read and apply */
    typed: new Set<string>(),
    applies: 0,
  };
  const port: WorkspacePort = {
    read: async (uri) =>
      files.has(uri)
        ? { text: files.get(uri)!, dirty: state.dirty.has(uri) }
        : undefined,
    isWritable: () => true,
    isBusy: (uri) => state.busy.has(uri),
    changedSinceRead: (uris) => uris.find((u) => state.typed.has(u)),
    apply: async (edits: PreparedEdit[]) => {
      state.applies++;
      if (state.fail) return false;
      for (const e of edits) {
        if (e.type === "create") files.set(e.uri, e.content);
        else if (e.type === "delete") files.delete(e.uri);
        else if (e.type === "rename") {
          files.set(e.to, files.get(e.uri)!);
          files.delete(e.uri);
        } else files.set(e.uri, applyResolved(files.get(e.uri)!, e.changes));
      }
      return true;
    },
  };
  return { port, files, state };
}
