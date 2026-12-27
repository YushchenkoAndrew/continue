/** What the task history needs from the running window. */
import { getTaskJournal, setTaskRetention } from "core/edit/journal";
import * as vscode from "vscode";

import type { VerticalDiffManager } from "../diff/vertical/manager";
import { setReviewPendingCheck } from "../editEngine/vscodePort";

import { clearTaskHistory } from "./handlers";

export function registerTaskHistory(
  context: vscode.ExtensionContext,
  verticalDiffManager: VerticalDiffManager,
) {
  setReviewPendingCheck((uri) => verticalDiffManager.isReviewPending(uri));
  setTaskRetention(() => {
    const config = vscode.workspace.getConfiguration("continue.taskHistory");
    return {
      maxTasks: config.get<number>("maxTasks", 200),
      maxDays: config.get<number>("maxDays", 30),
    };
  });
  context.subscriptions.push(
    vscode.commands.registerCommand("continue.clearTaskHistory", () =>
      clearTaskHistory(),
    ),
    // follow renames made in the editor, so that the changes can still be reverted
    vscode.workspace.onDidRenameFiles((e) => {
      try {
        for (const { oldUri, newUri } of e.files) {
          getTaskJournal().renamed(oldUri.toString(), newUri.toString());
        }
      } catch {
        console.warn("The task history could not follow a rename.");
      }
    }),
    { dispose: () => verticalDiffManager.dispose() },
  );
}
