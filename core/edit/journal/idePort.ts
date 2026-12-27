/** A workspace port for editors that only offer whole-file reads and writes. */
import type { IDE } from "../..";
import { applyResolved } from "../proposal/proposal";
import type { WorkspacePort } from "../proposal/transaction";

export function ideWorkspacePort(ide: IDE): WorkspacePort {
  return {
    read: async (uri) =>
      (await ide.fileExists(uri))
        ? { text: await ide.readFile(uri), dirty: false }
        : undefined,
    isWritable: () => true,
    apply: async (edits) => {
      if (edits.some((e) => e.type === "rename")) return false;
      for (const e of edits) {
        if (e.type === "create") await ide.writeFile(e.uri, e.content);
        else if (e.type === "delete") await ide.removeFile(e.uri);
        else if (e.type === "modify") {
          await ide.writeFile(
            e.uri,
            applyResolved(await ide.readFile(e.uri), e.changes),
          );
        }
      }
      return true;
    },
  };
}
