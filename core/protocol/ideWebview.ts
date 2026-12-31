import { ToIdeFromWebviewOrCoreProtocol } from "./ide";
import { ToWebviewFromIdeOrCoreProtocol } from "./webview";

import {
  AcceptOrRejectDiffPayload,
  AddToChatPayload,
  ApplyState,
  ApplyToFilePayload,
  ApplyTransactionPayload,
  ApplyTransactionResponse,
  HighlightedCodePayload,
  MessageContent,
  RangeInFileWithContents,
  SetCodeToEditPayload,
  ShowFilePayload,
} from "../";
import type {
  Attempt,
  RevertReport,
  TaskDetail,
  TaskRef,
  TaskStatus,
  TaskSummary,
} from "../edit/journal/types";

export type ToIdeFromWebviewProtocol = ToIdeFromWebviewOrCoreProtocol & {
  openUrl: [string, void];
  applyToFile: [ApplyToFilePayload, void];
  /** Several files changed as one step: shown together, then applied or not at all. */
  applyTransaction: [ApplyTransactionPayload, ApplyTransactionResponse];
  /** The answer to "edit/awaiting", and a look at the diff again. */
  "edit/decide": [{ toolCallId: string; accept: boolean }, void];
  "edit/review": [{ toolCallId: string }, void];
  "taskHistory/list": [
    { allWorkspaces?: boolean; status?: TaskStatus; query?: string },
    TaskSummary[],
  ];
  "taskHistory/get": [{ taskId: string }, TaskDetail | null];
  "taskHistory/openDiff": [{ taskId: string; opId?: string }, void];
  "taskHistory/openFile": [{ taskId: string; opId: string }, void];
  "taskHistory/revert": [{ taskId: string; opIds?: string[] }, RevertReport];
  "taskHistory/clear": [{ taskId?: string }, { removed: number }];
  /** a task's turn ended; `attempts` are its edits that changed nothing */
  "taskHistory/finish": [
    {
      task: TaskRef;
      outcome: "completed" | "cancelled" | "failed";
      attempts: Attempt[];
    },
    void,
  ];
  showTutorial: [undefined, void];
  showFile: [ShowFilePayload, void];
  toggleDevTools: [undefined, void];
  reloadWindow: [undefined, void];
  focusEditor: [undefined, void];
  toggleFullScreen: [{ newWindow?: boolean } | undefined, void];
  insertAtCursor: [{ text: string; task?: TaskRef }, void];
  replaceSelection: [{ text: string; task?: TaskRef }, void];
  smartInsert: [{ text: string; task?: TaskRef }, void];
  replaceSymbolAtCursor: [{ text: string; task?: TaskRef }, void];
  applyDiffBlock: [{ text: string; filepath?: string; task?: TaskRef }, void];
  copyText: [{ text: string }, void];
  /** Into a file that the user chooses; its path, or nothing when the user did not. */
  saveTextAs: [{ name: string; text: string }, string | undefined];
  "jetbrains/isOSREnabled": [undefined, boolean];
  "jetbrains/onLoad": [
    undefined,
    {
      windowId: string;
      serverUrl: string;
      workspacePaths: string[];
      vscMachineId: string;
      vscMediaUrl: string;
    },
  ];
  "jetbrains/getColors": [undefined, Record<string, string | null | undefined>];
  "vscode/openMoveRightMarkdown": [undefined, void];
  acceptDiff: [AcceptOrRejectDiffPayload, void];
  rejectDiff: [AcceptOrRejectDiffPayload, void];
  "edit/sendPrompt": [
    {
      prompt: MessageContent;
      range: RangeInFileWithContents;
    },
    string | undefined,
  ];
  "edit/addCurrentSelection": [undefined, void];
  "edit/clearDecorations": [undefined, void];
  "session/share": [{ sessionId: string }, void];
};

export type ToWebviewFromIdeProtocol = ToWebviewFromIdeOrCoreProtocol & {
  setInactive: [undefined, void];
  /**
   * A change of the agent waits for a yes or no, or does not wait any more. The chat answers
   * whether it can ask: "gone" when the call was stopped or belongs to another chat.
   */
  "edit/awaiting": [
    { toolCallId: string; waiting: boolean },
    "asked" | "gone" | undefined,
  ];
  newSessionWithPrompt: [{ prompt: string }, void];
  userInput: [{ input: string }, void];
  focusContinueInput: [undefined, void];
  focusContinueInputWithoutClear: [undefined, void];
  focusContinueInputWithNewSession: [undefined, void];
  highlightedCode: [HighlightedCodePayload, void];
  setCodeToEdit: [SetCodeToEditPayload, void];
  navigateTo: [{ path: string; toggle?: boolean }, void];
  addModel: [undefined, void];

  focusContinueSessionId: [{ sessionId: string | undefined }, void];
  newSession: [undefined, void];
  setTheme: [{ theme: any }, void];
  setColors: [{ [key: string]: string }, void];
  "jetbrains/editorInsetRefresh": [undefined, void];
  "jetbrains/isOSREnabled": [boolean, void];
  setupApiKey: [undefined, void];
  setupLocalConfig: [undefined, void];
  incrementFtc: [undefined, void];
  openOnboardingCard: [undefined, void];
  applyCodeFromChat: [undefined, void];
  updateApplyState: [ApplyState, void];
  exitEditMode: [undefined, void];
  focusEdit: [undefined, void];
  addToChat: [AddToChatPayload, void];
};
