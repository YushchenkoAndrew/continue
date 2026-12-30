import type { ApplyState } from "core";
import { Core } from "core/core";
import { DataLogger } from "core/data/log";
import { myersDiff } from "core/diff/myers";

import { ContinueGUIWebviewViewProvider } from "../ContinueGUIWebviewViewProvider";
import { editOutcomeTracker } from "../extension/EditOutcomeTracker";
import { VsCodeIde } from "../VsCodeIde";

import { editorQueue } from "./editorQueue";
import { recordReview, VerticalDiffManager } from "./vertical/manager";

/** Decides a diff. Waits for a change that is just being written to another file, but not for a model. */
export async function processDiff(
  ...args: Parameters<typeof decideDiff>
): Promise<void> {
  const [action, sidebar, , core, verticalDiffManager] = args;
  if (action === "reject") {
    // this is so that IDE reject diff command can also cancel apply
    core.invoke("cancelApply", undefined);
  }
  const closed = verticalDiffManager.isStreaming
    ? await decideDiff(...args)
    : await editorQueue.run(() => decideDiff(...args));
  // the chat may answer this with the next edit
  if (closed) await sidebar.webviewProtocol.request("updateApplyState", closed);
}

async function decideDiff(
  action: "accept" | "reject",
  sidebar: ContinueGUIWebviewViewProvider,
  ide: VsCodeIde,
  core: Core,
  verticalDiffManager: VerticalDiffManager,
  newFileUri?: string,
  streamId?: string,
  toolCallId?: string,
): Promise<ApplyState | undefined> {
  let newOrCurrentUri = newFileUri;
  if (!newOrCurrentUri) {
    const currentFile = await ide.getCurrentFile();
    newOrCurrentUri = currentFile?.path;
  }
  if (!newOrCurrentUri) {
    console.warn(
      `No file provided or current file open while attempting to resolve diff`,
    );
    return;
  }

  await ide.openFile(newOrCurrentUri);

  // If streamId is not provided, try to get it from the VerticalDiffManager
  if (!streamId) {
    streamId = verticalDiffManager.getStreamIdForFile(newOrCurrentUri);
  }

  const handler = verticalDiffManager.getHandlerForFile(newOrCurrentUri);
  // Clear vertical diffs depending on action; the history entry is written after saving
  const review = await verticalDiffManager.clearForfileUri(
    newOrCurrentUri,
    action === "accept",
    { record: false },
  );
  // "partial" when some blocks were decided the other way before
  const handlerOutcome = handler?.outcome;

  if (streamId) {
    // Capture file content before save to detect autoformatting
    const preSaveContent = await ide.readFile(newOrCurrentUri);

    // Record the edit outcome before updating the apply state
    await editOutcomeTracker.recordEditOutcome(
      streamId,
      action === "accept",
      DataLogger.getInstance(),
    );

    // Save the file
    await ide.saveFile(newOrCurrentUri);

    // Capture file content after save to detect autoformatting
    const postSaveContent = await ide.readFile(newOrCurrentUri);
    if (review) recordReview(review, postSaveContent);

    // Detect autoformatting by comparing normalized content
    let autoFormattingDiff: string | undefined;
    const normalizedPreSave = preSaveContent.trim();
    const normalizedPostSave = postSaveContent.trim();

    if (normalizedPreSave !== normalizedPostSave) {
      // Auto-formatting was applied by the editor
      const diffLines = myersDiff(preSaveContent, postSaveContent);
      autoFormattingDiff = diffLines
        .map((line) => {
          switch (line.type) {
            case "old":
              return `-${line.line}`;
            case "new":
              return `+${line.line}`;
            case "same":
              return ` ${line.line}`;
          }
        })
        .join("\n");
    }

    return {
      fileContent: postSaveContent, // Use post-save content
      filepath: newOrCurrentUri,
      streamId,
      status: "closed",
      numDiffs: 0,
      toolCallId,
      outcome: handlerOutcome,
      autoFormattingDiff, // Include autoformatting diff
    };
  } else {
    // Save the file even if no streamId
    await ide.saveFile(newOrCurrentUri);
    if (review) recordReview(review);
  }
}
