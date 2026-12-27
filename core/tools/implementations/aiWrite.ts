/**
 * The one way tools running in core change a file: checked against the file as it is now,
 * applied as a transaction, verified and written to the task history.
 */
import type { ToolExtras } from "../..";
import { getTaskJournal } from "../../edit/journal";
import { lineChanges } from "../../edit/journal/hunks";
import { ideWorkspacePort } from "../../edit/journal/idePort";
import { recordTransaction } from "../../edit/journal/record";
import { EditHistory } from "../../edit/proposal/history";
import {
  applyTransaction,
  FileOperation,
} from "../../edit/proposal/transaction";
import { ContinueError, ContinueErrorReason } from "../../util/errors";

export async function writeAsAi(
  extras: ToolExtras,
  uri: string,
  content: string,
  opts: {
    description: string;
    /** the text `content` was computed from; absent when the file should not exist yet */
    base?: string;
    /** agent bookkeeping such as the plan and memory files */
    internal?: boolean;
  },
): Promise<void> {
  const port = extras.ide.getWorkspacePort?.() ?? ideWorkspacePort(extras.ide);
  const current = await port.read(uri);
  if (current?.text === content) return;
  const operation: FileOperation =
    opts.base === undefined
      ? { type: "create", uri, content }
      : {
          type: "modify",
          uri,
          base: opts.base,
          changes: lineChanges(opts.base, content),
        };
  const result = await applyTransaction(port, [operation], {
    history: new EditHistory(),
    description: opts.description,
  });

  try {
    recordTransaction(
      getTaskJournal(),
      extras.task ?? {
        id: `tool:${extras.toolCallId ?? Date.now().toString(36)}`,
        description: opts.description,
        source: "agent",
      },
      await extras.ide.getWorkspaceDirs(),
      [operation],
      result,
      {
        description: opts.description,
        toolCallId: extras.toolCallId,
        tool: extras.tool?.function.name,
        internal: opts.internal,
      },
    );
  } catch {
    // the history must never break the edit it describes
  }

  if (result.status === "conflict") {
    throw new ContinueError(
      result.reason === "already-exists"
        ? ContinueErrorReason.FileAlreadyExists
        : ContinueErrorReason.FileWriteError,
      `Nothing was written to ${uri} (${result.reason}). Read the file again before writing it.`,
    );
  }
  if (result.status === "failed") {
    throw new ContinueError(
      ContinueErrorReason.FileWriteError,
      `The editor could not write ${uri}.`,
    );
  }
  // a file with the user's own unsaved changes is left for them to save
  if (!current?.dirty && (await port.save?.(uri)) === false) {
    throw new ContinueError(
      ContinueErrorReason.FileWriteError,
      `${uri} was edited in the editor but could not be saved, so the file on disk does not have the change. The file may have changed on disk; ask the user to resolve it.`,
    );
  }
}
