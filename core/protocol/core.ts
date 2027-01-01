import type { FoundConfig } from "../database/config/types";
import type { TablePart } from "../datasets/export";
import type { StartingPoints } from "../tools/projectIndex/startingPoints";
import type { ServerSupport } from "../llm/serverSupport";
import {
  BlockType,
  ConfigResult,
  DevDataLogEvent,
  ModelRole,
} from "@continuedev/config-yaml";
import type { ToolConfigReport } from "../config/toolConfigCheck";
import { ToolPolicy } from "@continuedev/terminal-security";

import {
  AutocompleteInput,
  RecentlyEditedRange,
} from "../autocomplete/util/types";
import { ProfileDescription } from "../config/ProfileLifecycleManager";
import { SharedConfigSchema } from "../config/sharedConfig";
import { GlobalContextModelSelections } from "../util/GlobalContext";
import type { ExecutionPlan } from "../tools/approval/plan";
import type { Approval } from "../tools/approval/registry";
import type { CustomToolList, CustomToolSource } from "../tools/custom/types";
import type { ChangeToInspect, InspectedChange } from "../edit/journal/inspect";
import type { CoreStats } from "../util/coreStats";
import type { EvidenceVersion } from "../util/evidence";
import type { RuntimeState } from "../util/runtimeState";
import type { TaskLedger, TaskSummary } from "../util/taskLedger";

import {
  BaseSessionMetadata,
  BrowserSerializedContinueConfig,
  ChatMessage,
  CompiledMessagesResult,
  CompleteOnboardingPayload,
  ContextItem,
  ContextItemWithId,
  ContextSubmenuItem,
  DiffLine,
  DocsIndexingDetails,
  ExperimentalModelRoles,
  FileSymbolMap,
  IdeSettings,
  LLMFullCompletionOptions,
  McpUiState,
  MessageOption,
  ModelDescription,
  PromptLog,
  RangeInFile,
  RangeInFileWithNextEditInfo,
  SerializedContinueConfig,
  Session,
  SiteIndexingConfig,
  SlashCommandDescWithSource,
  StreamDiffLinesPayload,
  ToolCall,
} from "../";
import { AutocompleteCodeSnippet } from "../autocomplete/snippets/types";
import { GetLspDefinitionsFunction } from "../autocomplete/types";
import { ConfigHandler } from "../config/ConfigHandler";
import { ProcessedItem } from "../nextEdit/NextEditPrefetchQueue";
import { NextEditOutcome } from "../nextEdit/types";
import type { ChangeRequest } from "../capabilities/manager";
import type {
  CapabilityFacts,
  CapabilityList,
  Check,
  Kind,
} from "../capabilities/types";
import type {
  DatabaseInfo,
  DatabaseLimits,
  DatabaseProfile,
  QueryRecord,
  Cell,
  TableSummary,
} from "../database/types";
import { ContinueErrorReason } from "../util/errors";
import type { CallFacts } from "../util/toolHealth";
import type { TaskRef } from "../edit/journal/types";

export enum OnboardingModes {
  API_KEY = "API Key",
  LOCAL = "Local",
}

export interface ListHistoryOptions {
  offset?: number;
  limit?: number;
  workspaceDirectory?: string;
}

export type ToCoreFromIdeOrWebviewProtocol = {
  // Special
  ping: [string, string];
  abort: [undefined, void];
  cancelApply: [undefined, void];

  // History
  "history/list": [ListHistoryOptions, BaseSessionMetadata[]];
  "history/delete": [{ id: string }, void];
  "history/load": [{ id: string }, Session];
  "history/save": [Session, void];
  "history/saveRuntime": [{ sessionId: string; state: RuntimeState }, void];
  "history/loadRuntime": [{ sessionId: string }, RuntimeState | undefined];
  /** Unfinished tasks of the open workspace, and what identifies that workspace. */
  "tasks/list": [
    undefined,
    { workspace: string; repos: string[]; tasks: TaskSummary[] },
  ];
  "tasks/load": [{ workspace: string; id: string }, TaskLedger | undefined];
  /** `saved` is false when a newer state of the task is already stored. */
  "tasks/save": [{ ledger: TaskLedger }, { saved: boolean }];
  /** Results of a task that may be on the disk, for after a restart (see util/evidenceStore.ts). */
  "evidence/keep": [
    {
      workspace: string;
      task: string;
      results: import("../util/evidenceStore").KeptResult[];
    },
    { kept: string[] },
  ];
  "evidence/check": [
    { workspace: string; task: string },
    import("../util/evidenceStore").KeptState[],
  ];
  "evidence/load": [
    { workspace: string; task: string; ref: string },
    (
      | (import("../util/evidenceStore").KeptResult &
          import("../util/evidenceStore").KeptState)
      | undefined
    ),
  ];
  "evidence/version": [{ since?: number } | undefined, EvidenceVersion];
  /** What accepted edits left in the files: whether it is on disk, and the diff. */
  "changes/inspect": [
    {
      journalTask: string;
      changes: ChangeToInspect[];
    },
    InspectedChange[],
  ];
  "context/affected": [
    { path: string; symbols: string[] },
    { affected: string[]; importers: number },
  ];
  "history/share": [{ id: string; outputDir?: string }, void];
  "history/clear": [undefined, void];
  "devdata/log": [DevDataLogEvent, void];
  "config/addOpenAiKey": [string, void];
  "config/addModel": [
    {
      model: SerializedContinueConfig["models"][number];
      role?: keyof ExperimentalModelRoles;
    },
    void,
  ];
  "config/addLocalWorkspaceBlock": [
    { blockType: BlockType; baseFilename?: string },
    void,
  ];
  "config/addGlobalRule": [undefined | { baseFilename?: string }, void];
  "config/toolConfig": [{ action: "check" | "apply" }, ToolConfigReport];
  "config/deleteRule": [{ filepath: string }, void];
  "config/newPromptFile": [undefined, void];
  "config/newAssistantFile": [undefined, void];
  "config/ideSettingsUpdate": [IdeSettings, void];
  "config/getSerializedProfileInfo": [
    undefined,
    {
      result: ConfigResult<BrowserSerializedContinueConfig>;
      profileId: string | null;
      profiles: ProfileDescription[];
    },
  ];
  "config/deleteModel": [{ title: string }, void];
  "config/refreshProfiles": [
    (
      | undefined
      | {
          reason?: string;
          selectProfileId?: string;
        }
    ),
    void,
  ];
  "config/openProfile": [{ profileId: string | undefined }, void];
  "config/updateSharedConfig": [SharedConfigSchema, SharedConfigSchema];
  "config/updateSelectedModel": [
    {
      profileId: string;
      role: ModelRole;
      title: string | null;
    },
    GlobalContextModelSelections,
  ];
  "context/getContextItems": [
    {
      name: string;
      query: string;
      fullInput: string;
      selectedCode: RangeInFile[];
      isInAgentMode: boolean;
    },
    ContextItemWithId[],
  ];

  "mcp/reloadServer": [
    {
      id: string;
    },
    void,
  ];
  "mcp/setServerEnabled": [{ id: string; enabled: boolean }, void];
  "mcp/getPrompt": [
    {
      serverName: string;
      promptName: string;
      args?: Record<string, string>;
    },
    {
      prompt: string;
      description: string | undefined;
    },
  ];
  "mcp/startAuthentication": [
    {
      serverId: string;
      serverUrl: string;
    },
    void,
  ];
  "mcp/removeAuthentication": [
    {
      serverId: string;
      serverUrl: string;
    },
    void,
  ];
  "context/getSymbolsForFiles": [{ uris: string[] }, FileSymbolMap];
  "context/loadSubmenuItems": [{ title: string }, ContextSubmenuItem[]];
  "autocomplete/complete": [AutocompleteInput, string[]];
  "context/addDocs": [SiteIndexingConfig, void];
  "context/removeDocs": [Pick<SiteIndexingConfig, "startUrl">, void];
  "context/indexDocs": [{ reIndex: boolean }, void];
  "autocomplete/cancel": [undefined, void];
  "autocomplete/accept": [{ completionId: string }, void];
  "nextEdit/predict": [
    {
      input: AutocompleteInput;
      options?: {
        withChain?: boolean;
        usingFullFileDiff?: boolean;
      };
    },
    NextEditOutcome | undefined,
  ];
  "nextEdit/reject": [{ completionId: string }, void];
  "nextEdit/accept": [{ completionId: string }, void];
  "nextEdit/startChain": [undefined, void];
  "nextEdit/deleteChain": [undefined, void];
  "nextEdit/isChainAlive": [undefined, boolean];
  "nextEdit/queue/getProcessedCount": [undefined, number];
  "nextEdit/queue/dequeueProcessed": [undefined, ProcessedItem | null];
  "nextEdit/queue/processOne": [
    {
      ctx: {
        completionId: string;
        manuallyPassFileContents?: string;
        manuallyPassPrefix?: string;
        selectedCompletionInfo?: {
          text: string;
          range: Range;
        };
        isUntitledFile: boolean;
        recentlyVisitedRanges: AutocompleteCodeSnippet[];
        recentlyEditedRanges: RecentlyEditedRange[];
      };
      recentlyVisitedRanges: AutocompleteCodeSnippet[];
      recentlyEditedRanges: RecentlyEditedRange[];
    },
    void,
  ];
  "nextEdit/queue/clear": [undefined, void];
  "nextEdit/queue/abort": [undefined, void];
  "llm/complete": [
    {
      prompt: string;
      completionOptions: LLMFullCompletionOptions;
      title: string;
    },
    string,
  ];
  "llm/listModels": [{ title: string }, string[] | undefined];
  /** Council: free the VRAM of the model `from` before running `to` (best effort). */
  "llm/switchModel": [{ from: string; to: string }, boolean];
  "llm/streamChat": [
    {
      messages: ChatMessage[];
      completionOptions: LLMFullCompletionOptions;
      title: string;
      /**
       * Optional: run this request on the chat-role model with this title
       * instead of the selected chat model. Used by council agents.
       */
      modelTitle?: string;
      messageOptions?: MessageOption;
      legacySlashCommandData?: {
        command: SlashCommandDescWithSource;
        input: string;
        contextItems: ContextItemWithId[];
        historyIndex: number;
        selectedCode: RangeInFile[];
      };
    },
    AsyncGenerator<ChatMessage, PromptLog>,
  ];
  streamDiffLines: [StreamDiffLinesPayload, AsyncGenerator<DiffLine>];
  getDiffLines: [{ oldContent: string; newContent: string }, DiffLine[]];
  "llm/compileChat": [
    { messages: ChatMessage[]; options: LLMFullCompletionOptions },
    CompiledMessagesResult,
  ];
  /** Whether the template of the chat model takes a user message after a tool result. */
  "llm/takesNoteAfterResults": [{ reasoning: boolean }, boolean];
  /** The commit and the files a task obviously begins with. */
  "tasks/startingPoints": [
    {
      request: string;
      budget: number;
      perFile: number;
      withTests?: boolean;
    },
    StartingPoints,
  ];
  /** Several tool calls per answer and a limit of thinking: whether the chat model's server does it. */
  "llm/serverSupport": [undefined, ServerSupport | undefined];
  "chatDescriber/describe": [
    {
      text: string;
    },
    string | undefined,
  ];
  "conversation/compact": [
    {
      index: number;
      sessionId: string;
      /** Rendered Agent Runtime State block (see core/util/runtimeState.ts). */
      agentState?: string;
    },
    string | undefined,
  ];
  "stats/getTokensPerDay": [
    undefined,
    { day: string; promptTokens: number; generatedTokens: number }[],
  ];
  "stats/getTokensPerModel": [
    undefined,
    { model: string; promptTokens: number; generatedTokens: number }[],
  ];
  "tts/kill": [undefined, void];

  // Codebase indexing
  "index/setPaused": [boolean, void];
  "index/forceReIndex": [
    undefined | { dirs?: string[]; shouldClearIndexes?: boolean },
    void,
  ];
  "index/indexingProgressBarInitialized": [undefined, void];
  "onboarding/complete": [CompleteOnboardingPayload, void];

  // File changes
  "files/changed": [{ uris?: string[] }, void];
  "files/opened": [{ uris?: string[] }, void];
  "files/created": [{ uris?: string[] }, void];
  /** Changes the editor's file watcher saw, whoever made them. No `uris`: it started watching. */
  "files/watched": [
    { uris?: string[]; /** files came or went */ structure?: boolean },
    void,
  ];
  "files/deleted": [{ uris?: string[] }, void];
  "files/closed": [{ uris?: string[] }, void];
  "files/smallEdit": [
    {
      actions: RangeInFileWithNextEditInfo[];
      configHandler: ConfigHandler;
      getDefsFromLspFunction: GetLspDefinitionsFunction;
      recentlyEditedRanges: RecentlyEditedRange[];
      recentlyVisitedRanges: AutocompleteCodeSnippet[];
    },
    void,
  ];

  // Docs etc. Indexing. TODO move codebase to this
  "indexing/reindex": [{ type: string; id: string }, void];
  "indexing/abort": [{ type: string; id: string }, void];
  "indexing/setPaused": [{ type: string; id: string; paused: boolean }, void];
  "docs/getSuggestedDocs": [undefined, void];
  "docs/initStatuses": [undefined, void];
  "docs/getDetails": [{ startUrl: string }, DocsIndexingDetails];
  "docs/getIndexedPages": [{ startUrl: string }, string[]];
  addAutocompleteModel: [{ model: ModelDescription }, void];

  "auth/getAuthUrl": [{ useOnboarding: boolean }, { url: string }];
  "tools/call": [
    {
      toolCall: ToolCall;
      task?: TaskRef;
      /** The ledger the call belongs to (see util/taskLedger.ts). */
      ledgerId?: string;
      /** The user's tool settings, sent with calls of tools that use other tools. */
      policies?: Record<string, ToolPolicy>;
      /** For calls that start a command: what the user saw and approved. */
      approval?: Approval;
    },
    {
      contextItems: ContextItem[];
      /** Nothing was run: it is not what was approved. This is what would run now. */
      ask?: ExecutionPlan;
      errorMessage?: string;
      errorReason?: ContinueErrorReason;
      mcpUiState?: McpUiState;
      /** Time the tool took in core (diagnostics only) */
      durationMs?: number;
      /** What the call did besides its result (diagnostics only) */
      facts?: CallFacts;
    },
  ];
  /** Ends a custom tool that is still running. */
  "tools/cancel": [{ toolCallId: string; rejected?: boolean }, void];
  /** The complete output of a test run; undefined when it is not kept any more. */
  "tests/rawOutput": [{ logId: string }, string | undefined];
  "capabilities/list": [undefined, CapabilityList];
  /** What the user does in the settings. The model has no way to send this. */
  "capabilities/plan": [ChangeRequest, CapabilityFacts & { hash: string }];
  "capabilities/apply": [ChangeRequest & { hash: string }, string];
  "capabilities/validate": [{ kind: Kind; name: string }, Check[]];
  "capabilities/dropDraft": [{ kind: Kind; name: string }, void];
  /** Connections of the user; the model has no way to send these. A password only ever goes in. */
  "db/list": [
    undefined,
    { connections: DatabaseInfo[]; limits: DatabaseLimits },
  ];
  "db/save": [
    { profile: Partial<DatabaseProfile>; password?: string; here?: boolean },
    DatabaseProfile,
  ];
  "db/test": [{ profile: Partial<DatabaseProfile>; password?: string }, string];
  "db/remove": [{ id: string }, void];
  "db/connect": [{ id: string }, string];
  /** What the project is configured for, without anything secret. `token` stands for what was shown. */
  "db/found": [
    undefined,
    { found: (FoundConfig & { token?: string })[]; notes: string[] },
  ];
  "db/useFound": [{ name: string; token: string }, string];
  "db/disconnect": [{ id: string }, void];
  "db/use": [{ id: string }, void];
  "db/tables": [{ id: string }, TableSummary[]];
  /** Rows of a table in the chat; nothing when its data is gone. */
  "data/page": [
    TablePart & { offset: number; limit: number },
    Cell[][] | undefined,
  ];
  /** All rows as text, for a file that the user saves. */
  "data/text": [
    TablePart & { names: string[]; format: "csv" | "tsv" },
    string | undefined,
  ];
  "db/table": [{ id: string; schema?: string; name: string }, string];
  /** How core does, in numbers (see util/diagnostics.ts). */
  "diagnostics/core": [undefined, CoreStats];
  "db/history": [undefined, QueryRecord[]];
  "db/cancel": [{ id: string }, void];
  "db/limits": [Partial<DatabaseLimits>, void];
  "customTools/list": [undefined, CustomToolList];
  /** `permissions` are the ones the user was shown. */
  "customTools/decide": [
    { path: string; approve: boolean; permissions: string[]; hash?: string },
    void,
  ];
  "customTools/setEnabled": [{ path: string; enabled: boolean }, void];
  "customTools/reload": [{ path?: string } | undefined, void];
  "customTools/create": [
    { name: string; source: CustomToolSource },
    { path: string },
  ];
  "tools/evaluatePolicy": [
    {
      toolName: string;
      basePolicy: ToolPolicy;
      parsedArgs: Record<string, unknown>;
      processedArgs?: Record<string, unknown>;
    },
    { policy: ToolPolicy; displayValue?: string },
  ];
  "tools/preprocessArgs": [
    { toolName: string; args: Record<string, unknown>; toolCallId?: string },
    {
      preprocessedArgs?: Record<string, unknown>;
      errorReason?: ContinueErrorReason;
      errorMessage?: string;
    },
  ];
  "clipboardCache/add": [{ content: string }, void];
  isItemTooBig: [{ item: ContextItemWithId }, boolean];
  "process/markAsBackgrounded": [{ toolCallId: string }, void];
  "process/isBackgrounded": [{ toolCallId: string }, boolean];
  "process/killTerminalProcess": [{ toolCallId: string }, void];
  "mdm/setLicenseKey": [{ licenseKey: string }, boolean];
  "models/fetch": [
    { provider: string; apiKey?: string; apiBase?: string },
    {
      name: string;
      modelId?: string;
      description?: string;
      icon?: string;
      popular?: boolean;
      contextLength?: number;
      maxTokens?: number;
      supportsTools?: boolean;
    }[],
  ];
};
