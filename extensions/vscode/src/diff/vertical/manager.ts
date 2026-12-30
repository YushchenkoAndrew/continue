import { ChatMessage, DiffLine, IDE, ILLM, RuleWithSource } from "core";
import { streamDiffLines } from "core/edit/streamDiffLines";
import { pruneLinesFromBottom, pruneLinesFromTop } from "core/llm/countTokens";
import { getMarkdownLanguageTagForFile } from "core/util";
import * as URI from "uri-js";
import * as vscode from "vscode";

import { isFastApplyModel } from "../../apply/utils";
import EditDecorationManager from "../../quickEdit/EditDecorationManager";
import { handleLLMError } from "../../util/errorHandling";
import { VsCodeWebviewProtocol } from "../../webviewProtocol";

import { myersDiff } from "core/diff/myers";
import { ApplyAbortManager } from "core/edit/applyAbortManager";
import { EDIT_MODE_STREAM_ID } from "core/edit/constants";
import { reviewOperation } from "core/edit/journal/review";
import { stripImages } from "core/util/messageContent";
import { StageTimer } from "core/util/stageTimer";
import { getLastNPathParts } from "core/util/uri";
import { editorQueue } from "../editorQueue";
import { editOutcomeTracker } from "../../extension/EditOutcomeTracker";
import {
  ChangeContext,
  currentChange,
  recordChange,
} from "../../taskHistory/context";
import { VerticalDiffHandler, VerticalDiffHandlerOptions } from "./handler";
import { getFirstChangedLine } from "./util";

/** What is needed to record a review once it is decided. */
interface Review {
  change: ChangeContext;
  uri: string;
  before: string;
  handler: VerticalDiffHandler;
}

/** A review that has been accepted or rejected, waiting to be written to the history. */
export interface DecidedReview {
  change: ChangeContext;
  uri: string;
  before: string;
  proposed: string;
  decided: string;
}

export function recordReview(review: DecidedReview, saved?: string) {
  const operation = reviewOperation(review.uri, { ...review, saved });
  if (operation) recordChange(review.change, operation);
}

export interface VerticalDiffCodeLens {
  start: number;
  numRed: number;
  numGreen: number;
}

export class VerticalDiffManager {
  public refreshCodeLens: () => void = () => {};

  private fileUriToHandler: Map<string, VerticalDiffHandler> = new Map();
  fileUriToCodeLens: Map<string, VerticalDiffCodeLens[]> = new Map();

  private userChangeListener: vscode.Disposable | undefined;
  private reviews: Map<string, Review> = new Map();

  logDiffs: DiffLine[] | undefined;

  constructor(
    private readonly webviewProtocol: VsCodeWebviewProtocol,
    private readonly editDecorationManager: EditDecorationManager,
    private readonly ide: IDE,
  ) {
    this.userChangeListener = undefined;
  }

  createVerticalDiffHandler(
    fileUri: string,
    startLine: number,
    endLine: number,
    options: VerticalDiffHandlerOptions,
  ): VerticalDiffHandler | undefined {
    const previous = this.fileUriToHandler.get(fileUri);
    if (previous) {
      void this.decide(fileUri, previous, false).then(
        (r) => r && recordReview(r),
      );
      this.fileUriToHandler.delete(fileUri);
    }
    const editor = vscode.window.activeTextEditor;
    if (editor && URI.equal(editor.document.uri.toString(), fileUri)) {
      const handler = new VerticalDiffHandler(
        startLine,
        endLine,
        editor,
        this.fileUriToCodeLens,
        this.clearForfileUri.bind(this),
        this.refreshCodeLens,
        options,
      );
      this.fileUriToHandler.set(fileUri, handler);
      this.reviews.set(fileUri, {
        change: currentChange(
          options.input ? `Edit: ${options.input}` : "Inline edit",
          "edit-mode",
        ),
        uri: fileUri,
        before: editor.document.getText(),
        handler,
      });
      return handler;
    } else {
      return undefined;
    }
  }

  getHandlerForFile(fileUri: string) {
    return this.fileUriToHandler.get(fileUri);
  }

  getStreamIdForFile(fileUri: string): string | undefined {
    return this.fileUriToHandler.get(fileUri)?.streamId;
  }

  // Creates a listener for document changes by user.
  private enableDocumentChangeListener(): vscode.Disposable | undefined {
    if (this.userChangeListener) {
      //Only create one listener per file
      return;
    }

    this.userChangeListener = vscode.workspace.onDidChangeTextDocument(
      (event) => {
        // Check if there is an active handler for the affected file
        const fileUri = event.document.uri.toString();
        const handler = this.getHandlerForFile(fileUri);
        if (handler) {
          // If there is an active diff for that file, handle the document change
          this.handleDocumentChange(event, handler);
        }
      },
    );
  }

  // Listener for user doc changes is disabled during updates to the text document by continue
  public disableDocumentChangeListener() {
    if (this.userChangeListener) {
      this.userChangeListener.dispose();
      this.userChangeListener = undefined;
    }
  }

  private handleDocumentChange(
    event: vscode.TextDocumentChangeEvent,
    handler: VerticalDiffHandler,
  ) {
    // Loop through each change in the event
    event.contentChanges.forEach((change) => {
      // Calculate the number of lines added or removed
      const linesAdded = change.text.split("\n").length - 1;
      const linesDeleted = change.range.end.line - change.range.start.line;
      const lineDelta = linesAdded - linesDeleted;

      // Update the diff handler with the new line delta
      handler.updateLineDelta(
        event.document.uri.toString(),
        change.range.start.line,
        lineDelta,
      );
    });
  }

  /** True while a diff in this file waits to be accepted or rejected. */
  isReviewPending(fileUri: string): boolean {
    return this.fileUriToHandler.has(fileUri);
  }

  pendingReview(fileUri: string) {
    const review = this.reviews.get(fileUri);
    if (!review || !this.fileUriToHandler.has(fileUri)) return undefined;
    return {
      toolCallId: review.change.toolCallId,
      streamId: review.handler.streamId,
      streaming: review.handler.streaming,
    };
  }

  /** A model is writing into some file right now: the user has to be able to stop it. */
  get isStreaming(): boolean {
    return [...this.fileUriToHandler.values()].some((h) => h.streaming);
  }

  /**
   * Drops a diff that could not be drawn, and says nobody that it was decided. Resolves to whether
   * the file is as it was before.
   */
  async abandon(fileUri: string): Promise<boolean> {
    const review = this.reviews.get(fileUri);
    const handler = this.fileUriToHandler.get(fileUri);
    this.reviews.delete(fileUri);
    this.fileUriToHandler.delete(fileUri);
    handler?.abandon();
    const document = vscode.workspace.textDocuments.find((d) =>
      URI.equal(d.uri.toString(), fileUri),
    );
    if (!review || !document) return false;
    if (document.getText() === review.before) return true;
    const edit = new vscode.WorkspaceEdit();
    edit.replace(
      document.uri,
      new vscode.Range(0, 0, document.lineCount, 0),
      review.before,
    );
    await vscode.workspace.applyEdit(edit);
    return document.getText() === review.before;
  }

  /** The editor of this file, active. */
  private async editorOf(fileUri: string | undefined) {
    const active = vscode.window.activeTextEditor;
    if (!fileUri || URI.equal(active?.document.uri.toString() ?? "", fileUri))
      return active;
    return vscode.window.showTextDocument(vscode.Uri.parse(fileUri), {
      preview: false,
    });
  }

  /** Accept or reject what is left of a review. Resolves once the document shows the result. */
  private decide(
    fileUri: string,
    handler: VerticalDiffHandler,
    accept: boolean,
  ): Promise<DecidedReview | undefined> {
    const review = this.reviews.get(fileUri);
    this.reviews.delete(fileUri);
    return Promise.resolve(handler.clear(accept)).then(() =>
      review && review.handler === handler
        ? {
            change: review.change,
            uri: review.uri,
            before: review.before,
            proposed: handler.proposedText(),
            decided: handler.documentText(),
          }
        : undefined,
    );
  }

  /**
   * `record: false`: the caller writes the history itself, after it has saved the file.
   * Resolves to the decided review, when there was one.
   */
  async clearForfileUri(
    fileUri: string | undefined,
    accept: boolean,
    { record = true }: { record?: boolean } = {},
  ): Promise<DecidedReview | undefined> {
    if (!fileUri) {
      const activeEditor = vscode.window.activeTextEditor;
      if (!activeEditor) {
        return;
      }
      fileUri = activeEditor.document.uri.toString();
    }

    const handler = this.fileUriToHandler.get(fileUri);
    let decided: Promise<DecidedReview | undefined> | undefined;
    if (handler) {
      decided = this.decide(fileUri, handler, accept);
      this.fileUriToHandler.delete(fileUri);
    }

    this.disableDocumentChangeListener();

    void vscode.commands.executeCommand(
      "setContext",
      "continue.diffVisible",
      false,
    );

    void this.webviewProtocol.request(
      "focusContinueInputWithoutClear",
      undefined,
    );

    const review = await decided;
    if (review && record) recordReview(review);
    return review;
  }

  /** The window is closing: note the reviews nobody decided, so that nothing goes unrecorded. */
  dispose() {
    for (const review of this.reviews.values()) {
      recordChange(review.change, {
        type: "modify",
        uri: review.uri,
        status: "failed",
        before: review.before,
        after: review.handler.proposedText(),
        note: "left undecided when the window closed; the inline diff may still be in the file",
      });
    }
    this.reviews.clear();
  }

  async acceptRejectVerticalDiffBlock(
    accept: boolean,
    fileUri?: string,
    index?: number,
  ) {
    const decide = () => this.decideBlock(accept, fileUri, index);
    return this.isStreaming ? decide() : editorQueue.run(decide);
  }

  private async decideBlock(accept: boolean, fileUri?: string, index?: number) {
    if (!fileUri) {
      const activeEditor = vscode.window.activeTextEditor;
      if (!activeEditor) {
        return;
      }
      fileUri = activeEditor.document.uri.toString();
    }

    if (typeof index === "undefined") {
      index = 0;
    }

    const blocks = this.fileUriToCodeLens.get(fileUri);
    const block = blocks?.[index];
    if (!blocks || !block) {
      return;
    }

    const handler = this.getHandlerForFile(fileUri);
    if (!handler) {
      return;
    }

    // Disable listening to file changes while continue makes changes
    this.disableDocumentChangeListener();

    // CodeLens object removed from editorToVerticalDiffCodeLens here
    await handler.acceptRejectBlock(
      accept,
      block.start,
      block.numGreen,
      block.numRed,
    );

    if (blocks.length === 1) {
      await this.clearForfileUri(fileUri, true);
    } else {
      // Re-enable listener for user changes to file
      this.enableDocumentChangeListener();
    }

    this.refreshCodeLens();
  }

  async streamDiffLines(
    diffStream: AsyncGenerator<DiffLine>,
    instant: boolean,
    streamId: string,
    toolCallId?: string,
    /** The file it is for; without it the active one. */
    target?: string,
  ) {
    vscode.commands.executeCommand("setContext", "continue.diffVisible", true);

    // Get the current editor fileUri/range
    let editor = await this.editorOf(target);
    if (!editor) {
      return;
    }
    const fileUri = editor.document.uri.toString();
    const startLine = 0;
    const endLine = editor.document.lineCount - 1;

    // Check for existing handlers in the same file the new one will be created in
    if (this.getHandlerForFile(fileUri)) {
      await this.clearForfileUri(fileUri, false);
    }

    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });

    // Create new handler with determined start/end
    const diffHandler = this.createVerticalDiffHandler(
      fileUri,
      startLine,
      endLine,
      {
        instant,
        onStatusUpdate: (status, numDiffs, fileContent, outcome) =>
          void this.webviewProtocol.request("updateApplyState", {
            streamId,
            status,
            numDiffs,
            fileContent,
            filepath: fileUri,
            toolCallId,
            outcome,
          }),
        streamId,
      },
    );

    if (!diffHandler) {
      console.warn("Issue occurred while creating new vertical diff handler");
      return;
    }

    if (editor.selection) {
      // Unselect the range
      editor.selection = new vscode.Selection(
        editor.selection.active,
        editor.selection.active,
      );
    }

    vscode.commands.executeCommand(
      "setContext",
      "continue.streamingDiff",
      true,
    );

    try {
      this.logDiffs = await diffHandler.run(diffStream);

      // enable a listener for user edits to file while diff is open
      this.enableDocumentChangeListener();
    } catch (e) {
      this.disableDocumentChangeListener();
      const handled = await handleLLMError(e);
      if (!handled) {
        let message = "Error streaming diffs";
        if (e instanceof Error) {
          message += `: ${e.message}`;
        }
        throw new Error(message);
      }
    } finally {
      vscode.commands.executeCommand(
        "setContext",
        "continue.streamingDiff",
        false,
      );
    }
  }

  async instantApplyDiff(
    oldContent: string,
    newContent: string,
    streamId: string,
    toolCallId: string | undefined,
    target: string,
  ) {
    if (this.getHandlerForFile(target)) {
      await this.clearForfileUri(target, false);
    }
    vscode.commands.executeCommand("setContext", "continue.diffVisible", true);

    const editor = await this.editorOf(target);
    const fileUri = editor?.document.uri.toString();
    if (!editor || !fileUri || !URI.equal(fileUri, target))
      throw new Error("the file could not be shown in the editor");
    // read again, as time has passed since the change was worked out
    if (editor.document.getText() !== oldContent)
      throw new Error("the file was changed at the same moment");

    const timer = new StageTimer("instantApplyDiff");
    const myersDiffs = myersDiff(oldContent, newContent);
    timer.mark("diff");

    const diffHandler = this.createVerticalDiffHandler(
      fileUri,
      0,
      editor.document.lineCount - 1,
      {
        instant: true,
        onStatusUpdate: (status, numDiffs, fileContent, outcome) =>
          void this.webviewProtocol.request("updateApplyState", {
            streamId,
            status,
            numDiffs,
            fileContent,
            filepath: fileUri,
            toolCallId,
            outcome,
          }),
        streamId,
      },
    );

    if (!diffHandler)
      throw new Error("another file became active at the same moment");

    await diffHandler.reapplyWithMyersDiff(myersDiffs);
    timer.mark("edit+decorate");

    const scrollToLine = getFirstChangedLine(myersDiffs, 0) ?? 0;
    const range = new vscode.Range(scrollToLine, 0, scrollToLine, 0);
    editor.revealRange(range, vscode.TextEditorRevealType.Default);

    this.enableDocumentChangeListener();

    await this.webviewProtocol.request("updateApplyState", {
      streamId,
      status: "done",
      numDiffs: this.fileUriToCodeLens.get(fileUri)?.length ?? 0,
      fileContent: editor.document.getText(),
      filepath: fileUri,
      toolCallId,
    });
    timer.mark("notify");
    timer.end();
  }

  async streamEdit({
    input,
    llm,
    streamId,
    quickEdit,
    range,
    newCode,
    toolCallId,
    rulesToInclude,
    isApply,
  }: {
    input: string;
    llm: ILLM;
    streamId?: string;
    quickEdit?: string;
    range?: vscode.Range;
    newCode?: string;
    toolCallId?: string;
    rulesToInclude: undefined | RuleWithSource[];
    isApply: boolean;
  }): Promise<string | undefined> {
    void vscode.commands.executeCommand(
      "setContext",
      "continue.diffVisible",
      true,
    );

    let editor = vscode.window.activeTextEditor;

    if (!editor) {
      return undefined;
    }

    const fileUri = editor.document.uri.toString();

    let startLine, endLine: number;

    if (range) {
      startLine = range.start.line;
      endLine = range.end.line;
    } else {
      startLine = editor.selection.start.line;
      endLine = editor.selection.end.line;
    }

    // Check for existing handlers in the same file the new one will be created in
    const existingHandler = this.getHandlerForFile(fileUri);

    if (existingHandler) {
      if (quickEdit) {
        // Previous diff was a quickEdit
        // Check if user has highlighted a range
        let rangeBool =
          startLine !== endLine ||
          editor.selection.start.character !== editor.selection.end.character;

        // Check if the range is different from the previous range
        let newRangeBool =
          startLine !== existingHandler.range.start.line ||
          endLine !== existingHandler.range.end.line;

        if (!rangeBool || !newRangeBool) {
          // User did not highlight a new range -> use start/end from the previous quickEdit
          startLine = existingHandler.range.start.line;
          endLine = existingHandler.range.end.line;
        }
      }

      // Clear the previous handler
      // This allows the user to edit above the changed area,
      // but extra delta was added for each line generated by Continue
      // Before adding this back, we need to distinguish between human and Continue
      // let effectiveLineDelta =
      //   existingHandler.getLineDeltaBeforeLine(startLine);
      // startLine += effectiveLineDelta;
      // endLine += effectiveLineDelta;

      await this.clearForfileUri(fileUri, false);
    }

    await new Promise((resolve) => {
      setTimeout(resolve, 150);
    });

    // Create new handler with determined start/end
    const diffHandler = this.createVerticalDiffHandler(
      fileUri,
      startLine,
      endLine,
      {
        instant: isFastApplyModel(llm),
        input,
        onStatusUpdate: (status, numDiffs, fileContent, outcome) =>
          streamId &&
          void this.webviewProtocol.request("updateApplyState", {
            streamId,
            status,
            numDiffs,
            fileContent,
            filepath: fileUri,
            toolCallId,
            outcome,
          }),
        streamId,
      },
    );

    if (!diffHandler) {
      console.warn("Issue occurred while creating new vertical diff handler");
      return undefined;
    }

    let selectedRange = diffHandler.range;

    // Only if the selection is empty, use exact prefix/suffix instead of by line
    if (selectedRange.isEmpty) {
      selectedRange = new vscode.Range(
        editor.selection.start.with(undefined, 0),
        editor.selection.end.with(undefined, Number.MAX_SAFE_INTEGER),
      );
    }

    const rangeContent = editor.document.getText(selectedRange);
    const prefix = pruneLinesFromTop(
      editor.document.getText(
        new vscode.Range(new vscode.Position(0, 0), selectedRange.start),
      ),
      llm.contextLength / 4,
      llm.model,
    );
    const suffix = pruneLinesFromBottom(
      editor.document.getText(
        new vscode.Range(
          selectedRange.end,
          new vscode.Position(editor.document.lineCount, 0),
        ),
      ),
      llm.contextLength / 4,
      llm.model,
    );

    let overridePrompt: ChatMessage[] | undefined;
    if (llm.promptTemplates?.apply) {
      const filepath = getLastNPathParts(fileUri, 1);
      const rendered = llm.renderPromptTemplate(llm.promptTemplates.apply, [], {
        original_code: rangeContent,
        new_code: newCode ?? "",
        filepath,
      });
      overridePrompt =
        typeof rendered === "string"
          ? [{ role: "user", content: rendered }]
          : rendered;
    }

    if (editor.selection) {
      // Unselect the range
      editor.selection = new vscode.Selection(
        editor.selection.active,
        editor.selection.active,
      );
    }

    void vscode.commands.executeCommand(
      "setContext",
      "continue.streamingDiff",
      true,
    );

    this.editDecorationManager.clear();

    const abortManager = ApplyAbortManager.getInstance();
    const abortController = abortManager.get(fileUri);

    try {
      const streamedLines: string[] = [];

      async function* recordedStream() {
        const stream = streamDiffLines(
          {
            highlighted: rangeContent,
            prefix,
            suffix,
            input,
            language: getMarkdownLanguageTagForFile(fileUri),
            type: isApply ? "apply" : "edit",
            newCode: newCode ?? "",
            includeRulesInSystemMessage: !!rulesToInclude && !isApply,
            modelTitle: llm.title ?? llm.model,
          },
          llm,
          abortController,
          overridePrompt,
          rulesToInclude,
        );

        for await (const line of stream) {
          if (line.type === "new" || line.type === "same") {
            streamedLines.push(line.line);
          }
          yield line;
        }
      }

      this.logDiffs = await diffHandler.run(recordedStream());

      // enable a listener for user edits to file while diff is open
      this.enableDocumentChangeListener();

      if (abortController.signal.aborted) {
        void vscode.commands.executeCommand("continue.rejectDiff");
      }

      const fileAfterEdit = `${prefix}${streamedLines.join("\n")}${suffix}`;
      await this.trackEditInteraction({
        model: llm,
        filepath: fileUri,
        prompt: input,
        fileAfterEdit,
      });

      return fileAfterEdit;
    } catch (e) {
      this.disableDocumentChangeListener();
      const handled = await handleLLMError(e);
      if (!handled) {
        let message = "Error streaming edit diffs";
        if (e instanceof Error) {
          message += `: ${e.message}`;
        }
        throw new Error(message);
      }
    } finally {
      void vscode.commands.executeCommand(
        "setContext",
        "continue.streamingDiff",
        false,
      );
    }
  }

  async trackEditInteraction({
    model,
    filepath,
    prompt,
    fileAfterEdit,
  }: {
    model: ILLM;
    filepath: string;
    prompt: string;
    fileAfterEdit: string | undefined;
  }) {
    // Get previous code content for outcome tracking
    const previousCode = await this.ide.readFile(filepath);
    const newCode = fileAfterEdit ?? "";
    const previousCodeLines = previousCode.split("\n").length;
    const newCodeLines = newCode.split("\n").length;
    const lineChange = newCodeLines - previousCodeLines;

    // Store pending edit data for outcome tracking
    editOutcomeTracker.trackEditInteraction({
      streamId: EDIT_MODE_STREAM_ID,
      timestamp: new Date().toISOString(),
      modelProvider: model.underlyingProviderName,
      modelName: model.title ?? "",
      modelTitle: model.title ?? "",
      prompt: stripImages(prompt),
      completion: newCode,
      previousCode,
      newCode,
      filepath: filepath,
      previousCodeLines,
      newCodeLines,
      lineChange,
    });
  }
}
