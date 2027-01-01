import { isWorkflowCall } from "core/capabilities/workflowRun";
import { nextWorkflowCalls, workflowNote } from "../../util/workflowSteps";
import { toolHealth } from "core/util/toolHealth";
import { createAsyncThunk, unwrapResult } from "@reduxjs/toolkit";
import { unknownSources } from "../../util/citations";
import {
  ChatMessage,
  Tool,
  IDE,
  LLMFullCompletionOptions,
  ModelDescription,
  RuleMetadata,
} from "core";
import { contextBudget, withReserveFor } from "core/util/contextBudget";
import { memoryPaths } from "core/tools/memory/memoryStore";
import { getRuleId } from "core/llm/rules/getSystemMessageWithRules";
import type { ServerSupport } from "core/llm/serverSupport";
import { ToCoreProtocol } from "core/protocol";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "core/tools/builtIn";
import { ChunkBatcher } from "core/util/chunkBatcher";
import { perf } from "core/util/perfTrace";
import { LoopGuard } from "core/util/repetitionDetector";
import { renderChatMessage } from "core/util/messageContent";
import { estimateTokens } from "core/util/tokenEstimate";
import {
  consumeRecoveryNote,
  peekRecoveryNote,
  runtimeOutsideNotes,
  runtimeStepStarted,
  runtimeTurnEnded,
} from "../../util/agentRuntime";
import {
  cacheReported,
  stateMessageRefused,
  statePlaceOf,
} from "../../util/statePlace";
import {
  extraTokens,
  requestTokens,
  tokenFactor,
  useTokenFactorOf,
  longestAnswer,
} from "../../util/tokenFactor";
import {
  COMPACTION_THRESHOLD,
  CONDENSE_TO,
  KEEP_RECENT_ASSISTANT_STEPS,
  pickCompactionIndex,
  stepsThatFit,
  shouldCompact,
} from "../../util/autoCompaction";
import {
  answerCalled,
  compactionPlan,
  partsDone,
  takeFreshStart,
  condenseHelp,
  endOfAnnouncement,
  endOfTurnProblem,
  firstCalls,
  giveUpNote,
  hasEditsToInspect,
  hasItems,
  historyAsSent,
  inspectEdits,
  itemBegins,
  ownCalls,
  ledgerIdOf,
  refreshEvidence,
  requestCompiled,
  serverAnswered,
  serverSays,
  serverWrote,
  resumeContext,
  taskCompacted,
  taskModelTime,
  taskNote,
  taskRequestStarted,
  failedBeforeRun,
  taskTurnEnded,
  testRunDue,
  thinkingLimit,
  useBudget,
  offeredTools,
  toolTokens,
  useRoom,
} from "../../util/taskExecution";
import { unknownValues } from "../../util/givenValues";
import { notOffered } from "../../util/notOffered";
import { terminalGitRedirect } from "../../util/terminalGitRedirect";
import { checkOutsideChanges } from "../../util/contextRefresh";
import { changesBefore, runTogether } from "../../util/editCoordinator";
import { planProblem, waysToAsk } from "../../util/planChecks";
import { selectActiveTools } from "../selectors/selectActiveTools";
import { toolMessage } from "./streamResponseAfterToolCall";
import { selectSelectedChatModel } from "../slices/configSlice";
import {
  abortStream,
  addPromptCompletionPair,
  clearAssistantPlaceholder,
  discardPartialStream,
  errorToolCall,
  setActive,
  setAppliedRulesAtIndex,
  setContextPercentage,
  setInactive,
  setInlineErrorMessage,
  setIsPruned,
  setToolGenerated,
  streamUpdate,
  updateHistoryItemAtIndex,
} from "../slices/sessionSlice";
import { lastUserIndex } from "../../util/agentPlan";
import {
  AppThunkDispatch,
  RootState,
  ThunkApiType,
  ThunkExtrasType,
} from "../store";
import { constructMessages } from "../util/constructMessages";
import {
  executionNotes,
  executionNudge,
  MAX_EXECUTION_NUDGES,
} from "../util/executionGuard";

import { modelSupportsNativeTools } from "core/llm/toolSupport";
import { isLocalServer } from "core/llm/unloadModel";
import { applyToolOverrides } from "core/tools/applyToolOverrides";
import { addSystemMessageToolsToSystemMessage } from "core/tools/systemMessageTools/buildToolsSystemMessage";
import { interceptSystemToolCalls } from "core/tools/systemMessageTools/interceptSystemToolCalls";
import { SystemMessageToolCodeblocksFramework } from "core/tools/systemMessageTools/toolCodeblocks";

import {
  selectCurrentToolCalls,
  selectPendingToolCalls,
} from "../selectors/selectToolCalls";
import { getBaseSystemMessage } from "../util/getBaseSystemMessage";
import { autoCompact } from "./autoCompact";
import {
  condense,
  condensedOutputs,
  CondenseLimits,
  recentStepsFrom,
} from "../util/condense";
import { fitToBudget } from "../util/fitToBudget";
import { selectStubbedToolOutputs } from "../util/supersededReads";
import { appendTailNote, noteInOwnMessage } from "../util/tailNote";
import { lastUserMessageId, selectCouncilNote } from "./council";
import { callToolById, verificationRefusal } from "./callToolById";
import { firstLook } from "./firstLook";
import { evaluateToolPolicies } from "./evaluateToolPolicies";
import { preprocessToolCalls } from "./preprocessToolCallArgs";
import { streamResponseAfterToolCall } from "./streamResponseAfterToolCall";

/**
 * Builds completion options with reasoning configuration based on session state and model capabilities.
 *
 * @param baseOptions - Base completion options to extend
 * @param hasReasoningEnabled - Whether reasoning is enabled in the session
 * @param model - The selected model with provider and completion options
 * @returns Completion options with reasoning configuration
 */
function buildReasoningCompletionOptions(
  baseOptions: LLMFullCompletionOptions,
  hasReasoningEnabled: boolean | undefined,
  model: ModelDescription,
): LLMFullCompletionOptions {
  if (hasReasoningEnabled === undefined) {
    return baseOptions;
  }

  const reasoningOptions: LLMFullCompletionOptions = {
    ...baseOptions,
    reasoning: !!hasReasoningEnabled,
  };

  // Add reasoning budget tokens if reasoning is enabled and provider supports it
  if (hasReasoningEnabled && model.underlyingProviderName !== "ollama") {
    // Ollama doesn't support limiting reasoning tokens at this point
    reasoningOptions.reasoningBudgetTokens =
      model.completionOptions?.reasoningBudgetTokens ?? 2048;
  }

  return reasoningOptions;
}

/**
 * One short line, only when memory files exist: the content itself is fetched
 * on demand, so persistent memory costs almost nothing per request.
 */
async function getMemoryHint(
  ide: IDE,
  activeTools: { function: { name: string } }[],
  /** The extension resumes tasks itself; the file only matters without a ledger. */
  hasLedger: boolean,
): Promise<string> {
  try {
    const names = new Set(activeTools.map((t) => t.function.name));
    const root = (await ide.getWorkspaceDirs())[0];
    if (!root) return "";
    const { project, task } = memoryPaths(root);
    const hints: string[] = [];
    if (
      names.has(BuiltInToolNames.GetProjectMemory) &&
      (await ide.fileExists(project))
    ) {
      hints.push("project memory exists (get_project_memory)");
    }
    if (
      !hasLedger &&
      names.has(BuiltInToolNames.GetTaskState) &&
      (await ide.fileExists(task))
    ) {
      hints.push(
        "a saved task exists (get_task_state): if the user continues earlier work, read it and resume at the first unfinished step instead of starting over",
      );
    }
    return hints.length ? `\n\nNote: ${hints.join("; ")}.` : "";
  } catch {
    return "";
  }
}

// The hint can only change when the agent itself saves memory; computing it once per user
// message keeps it out of the per-step work (two IPC calls) and the system message stable.
let turnHint: { key: string; hint: string } | undefined;

async function getTurnMemoryHint(
  sessionId: string,
  history: RootState["session"]["history"],
  ide: IDE,
  activeTools: { function: { name: string } }[],
): Promise<string> {
  const names = new Set(activeTools.map((t) => t.function.name));
  const key = [
    sessionId,
    lastUserMessageId(history),
    names.has(BuiltInToolNames.GetProjectMemory),
    names.has(BuiltInToolNames.GetTaskState),
  ].join("|");
  if (turnHint?.key !== key) {
    perf.count(sessionId, "cacheMisses");
    turnHint = {
      key,
      hint: await getMemoryHint(ide, activeTools, !!ledgerIdOf(sessionId)),
    };
  } else {
    perf.count(sessionId, "cacheHits");
  }
  return turnHint.hint;
}

/** Rough size of a request in characters, for the performance counters (no copying, no logging). */
function approxChars(messages: { content?: unknown }[]): number {
  let n = 0;
  for (const m of messages) {
    const c = m.content;
    if (typeof c === "string") n += c.length;
    else if (Array.isArray(c)) {
      for (const part of c) {
        if (
          part &&
          typeof part === "object" &&
          "text" in part &&
          typeof part.text === "string"
        ) {
          n += part.text.length;
        }
      }
    }
  }
  return n;
}

const LOOP_RETRY_NOTE =
  "\n\nYour previous attempt got stuck repeating itself. Do not re-analyse. Take the single most useful next action now: call a tool, or give a short answer.";

// How many times a turn was pushed to keep working, per user message (see executionGuard).
const executionNudges = new Map<string, number>();

function nudgeKey(sessionId: string, history: { message: { id?: string } }[]) {
  let i = history.length - 1;
  while (i >= 0 && (history[i].message as { role?: string }).role !== "user")
    i--;
  return `${sessionId}:${i >= 0 ? (history[i].message.id ?? i) : "none"}`;
}

/** Whether the reasoning of earlier turns stays in the request, for the latest user message. */
let reasoningKept: { turn: string; kept: boolean } | undefined;

/** What the server can do, for the latest user message. */
let server:
  { turn: string; asked: number; says: ServerSupport | undefined } | undefined;

/** Share of the room for the conversation that its latest steps may keep when the rest is replaced. */
const KEPT_BY_COMPACTION = 0.15;

/**
 * What follows an answer: its calls are checked, asked about where that is set, run in their order,
 * and the next step begins. The same for calls of the model and for those of a workflow.
 */
async function runCallsOfAnswer(o: {
  dispatch: AppThunkDispatch;
  extra: ThunkExtrasType;
  getState: () => RootState;
  activeTools: Tool[];
  depth: number;
  givingUp: boolean;
  legacySlashCommandData?: ToCoreProtocol["llm/streamChat"][0]["legacySlashCommandData"];
  streamAborter: AbortController;
  /** Of the conversation when the answer began, to take back an answer that did nothing. */
  startHistoryLength: number;
  startedOnEmptyAssistant: boolean;
}): Promise<void> {
  const {
    dispatch,
    extra,
    getState,
    activeTools,
    depth,
    givingUp,
    legacySlashCommandData,
    streamAborter,
    startHistoryLength,
    startedOnEmptyAssistant,
  } = o;
  // Tool call sequence:
  // 1. Mark generating tool calls as generated
  const state1 = getState();
  if (streamAborter.signal.aborted || !state1.session.isStreaming) {
    return;
  }
  const originalToolCalls = selectCurrentToolCalls(state1);
  answerCalled(state1.session.id, originalToolCalls.length);
  const generatingCalls = originalToolCalls.filter(
    (tc) => tc.status === "generating",
  );
  for (const { toolCallId } of generatingCalls) {
    dispatch(
      setToolGenerated({
        toolCallId,
        tools: state1.config.config.tools,
      }),
    );
  }

  // The turn was to end with an answer, and the model asks for one more tool anyway
  if (givingUp && originalToolCalls.length > 0) {
    for (const { toolCallId } of originalToolCalls)
      dispatch(
        errorToolCall({
          toolCallId,
          output: [
            {
              name: "Not run",
              description: "The turn has ended",
              content:
                "Not run: nothing new came of the last calls, so the turn ended here.",
              icon: "problems",
            },
          ],
        }),
      );
    dispatch(setInactive());
    runtimeTurnEnded(
      state1.session.id,
      getState().session.history,
      "idle",
      taskTurnEnded(state1.session.id, "idle"),
    );
    return;
  }

  // 1a. Only what was offered with this request is run: not a tool of another mode, not one the
  // user has turned off (also while the model was writing), not one that does not exist
  const usable = new Set(selectActiveTools(state1).map((t) => t.function.name));
  const offered = activeTools.filter((t) => usable.has(t.function.name));
  for (const { toolCallId, toolCall } of originalToolCalls) {
    const tool = offered.find(
      (t) => t.function.name === toolCall.function.name,
    );
    toolHealth.asked(
      state1.session.id,
      toolCallId,
      // a name the model has made up is its text, not ours
      tool?.function.name ?? "(not offered)",
      tool?.readonly,
    );
  }
  for (const tc of selectPendingToolCalls(getState())) {
    const content = notOffered(
      tc.toolCall.function.name,
      offered,
      state1.config.config.tools,
      state1.session.mode,
      usable,
    );
    if (!content) continue;
    failedBeforeRun(state1.session.id, tc, content);
    toolHealth.because(state1.session.id, tc.toolCallId, "not-offered");
    dispatch(
      errorToolCall({
        toolCallId: tc.toolCallId,
        output: [
          {
            name: "Tool not available",
            description: "Not run",
            content,
            icon: "problems",
          },
        ],
      }),
    );
  }

  // 1b. Tests and checks nobody asked for: said now, not after the user has approved them
  for (const tc of selectPendingToolCalls(getState())) {
    const { id, history } = getState().session;
    if (changesBefore(history, tc.toolCallId)) continue;
    // the user has started the workflow and seen this step on its card
    if (isWorkflowCall(tc.toolCallId)) continue;
    const invented = unknownValues(
      history,
      tc.toolCall.function.name,
      tc.parsedArgs,
    );
    const content =
      invented ??
      verificationRefusal(
        id,
        history,
        tc.toolCall.function.name,
        tc.parsedArgs,
        tc.toolCallId,
      );
    if (content) failedBeforeRun(id, tc, content);
    if (content)
      dispatch(
        errorToolCall({
          toolCallId: tc.toolCallId,
          output: [
            {
              name: "Not run",
              description: invented
                ? "Values without a source"
                : "Not asked for",
              content,
              icon: "problems",
            },
          ],
        }),
      );
  }

  // 2. Pre-process args to catch invalid args before checking policies
  const state2 = getState();
  if (streamAborter.signal.aborted || !state2.session.isStreaming) {
    return;
  }
  const generatedCalls2 = selectPendingToolCalls(state2);
  await preprocessToolCalls(
    dispatch,
    extra.ideMessenger,
    generatedCalls2,
    getState,
  );

  const ways = () => waysToAsk(activeTools, getState().ui.toolSettings);

  // 2b. A plan step for an edit may not be marked done before anything was changed. With other
  // calls before it in the same step it is judged after them (see callToolById).
  for (const tc of selectPendingToolCalls(getState())) {
    const { id, history } = getState().session;
    if (changesBefore(history, tc.toolCallId)) continue;
    const problem = planProblem(id, history, tc, ways());
    if (problem) {
      failedBeforeRun(id, tc, problem);
      dispatch(
        errorToolCall({
          toolCallId: tc.toolCallId,
          output: [
            {
              name: "Plan not updated",
              description: "Step not complete",
              content: problem,
              icon: "problems",
            },
          ],
        }),
      );
    }
  }

  // 2c. Git inspection goes to the git_* tools, not to a terminal the user has to approve
  for (const tc of selectPendingToolCalls(getState())) {
    const name = tc.toolCall.function.name;
    let refusal: { name: string; description: string } | undefined;
    let content: string | undefined;
    if (name === BuiltInToolNames.RunTerminalCommand) {
      content = terminalGitRedirect(
        state1.session.id,
        getState().session.history,
        activeTools,
        tc.toolCallId,
        tc.parsedArgs?.command,
      );
      refusal = { name: "Use the Git tools", description: "Not run" };
    }
    if (content && refusal) {
      dispatch(
        errorToolCall({
          toolCallId: tc.toolCallId,
          output: [{ ...refusal, content, icon: "problems" }],
        }),
      );
    }
  }

  // 3. Security check: evaluate updated policies based on args
  const state3 = getState();
  if (streamAborter.signal.aborted || !state3.session.isStreaming) {
    return;
  }
  const generatedCalls3 = selectPendingToolCalls(state3);
  const toolPolicies = state3.ui.toolSettings;
  const policies = await evaluateToolPolicies(
    dispatch,
    extra.ideMessenger,
    activeTools,
    generatedCalls3,
    toolPolicies,
  );
  const autoApprovedPolicies = policies.filter(
    ({ policy }) => policy === "allowedWithoutPermission",
  );
  const needsApprovalPolicies = policies.filter(
    ({ policy }) => policy === "allowedWithPermission",
  );

  for (const { policy, toolCallState } of policies)
    if (policy !== "disabled")
      toolHealth.validated(
        state3.session.id,
        toolCallState.toolCallId,
        policy === "allowedWithPermission" ? "waiting" : "not needed",
      );

  // Refused already, while others of the step still run: its result is there for the next request
  if (selectPendingToolCalls(getState()).length > 0)
    for (const tc of selectCurrentToolCalls(getState()))
      if (tc.status === "errored") dispatch(streamUpdate([toolMessage(tc)]));

  // 4. Execute remaining tool calls
  if (originalToolCalls.length === 0) {
    // The model stopped without acting. If the request was to implement something (or the
    // plan has open steps), discard that reply and try once more with a short note.
    if (
      state1.session.mode === "agent" &&
      activeTools.length > 0 &&
      !givingUp &&
      !streamAborter.signal.aborted
    ) {
      // each part of a task can need its own
      const key = `${nudgeKey(state1.session.id, getState().session.history)}/${partsDone(state1.session.id)}`;
      const used = executionNudges.get(key) ?? 0;
      const ended = getState().session.history;
      const answered = ended
        .slice(startHistoryLength - 1)
        .filter((h) => h.message.role === "assistant")
        .map((h) => renderChatMessage(h.message))
        .join("\n");
      // the work on a task of the list is done and tested, only the note about it is missing
      const own = endOfAnnouncement(answered)
        ? undefined
        : ownCalls(state1.session.id, answered);
      if (own) {
        dispatch(
          streamUpdate([{ role: "assistant", content: "", toolCalls: own }]),
        );
        await runCallsOfAnswer(o);
        return;
      }
      const note =
        (hasItems(state1.session.id)
          ? undefined
          : executionNudge(ended, used)) ??
        (used < MAX_EXECUTION_NUDGES
          ? // an untrue report is named even when the run is what comes next
            [
              endOfTurnProblem(state1.session.id, answered),
              used === 0 ? unknownSources(ended, answered) : undefined,
              testRunDue(state1.session.id, ended, ways()),
            ]
              .filter(Boolean)
              .join("\n\n") || undefined
          : undefined);
      if (note) {
        executionNudges.set(key, used + 1);
        dispatch(discardPartialStream(startHistoryLength));
        if (startedOnEmptyAssistant) {
          dispatch(clearAssistantPlaceholder(startHistoryLength - 1));
        }
        unwrapResult(
          await dispatch(
            streamNormalInput({
              legacySlashCommandData,
              depth,
              executionNote: note,
            }),
          ),
        );
        return;
      }
    }
    dispatch(setInactive());
    runtimeTurnEnded(
      state1.session.id,
      getState().session.history,
      "idle",
      taskTurnEnded(state1.session.id, "idle"),
    );
  } else if (needsApprovalPolicies.length > 0) {
    // What is allowed runs up to the first call that has to be asked for, as it would one answer
    // at a time (an edit, then the test run the user is asked about). Behind that, only reads.
    const firstAsked = policies.findIndex(
      ({ policy }) => policy === "allowedWithPermission",
    );
    const runNow = autoApprovedPolicies.filter(
      (p) =>
        policies.indexOf(p) < firstAsked ||
        (p.toolCallState.tool?.group === BUILT_IN_GROUP_NAME &&
          p.toolCallState.tool?.readonly),
    );

    if (runNow.length > 0) {
      const state4 = getState();
      if (streamAborter.signal.aborted || !state4.session.isStreaming) {
        return;
      }
      await runTogether(runNow, async ({ toolCallState }) => {
        unwrapResult(
          await dispatch(
            callToolById({
              toolCallId: toolCallState.toolCallId,
              isAutoApproved: true,
              depth: depth + 1,
            }),
          ),
        );
      });
    }

    dispatch(setInactive());
    runtimeTurnEnded(state1.session.id, getState().session.history, "approval");
    taskTurnEnded(state1.session.id, "approval");
  } else {
    // auto stream cases increase thunk depth by 1 for debugging
    const state4 = getState();
    const generatedCalls4 = selectPendingToolCalls(state4);
    if (streamAborter.signal.aborted || !state4.session.isStreaming) {
      return;
    }
    if (generatedCalls4.length > 0) {
      await runTogether(generatedCalls4, async ({ toolCallId }) => {
        unwrapResult(
          await dispatch(
            callToolById({
              toolCallId,
              isAutoApproved: true,
              depth: depth + 1,
            }),
          ),
        );
      });
    } else {
      for (const { toolCallId } of originalToolCalls) {
        unwrapResult(
          await dispatch(
            streamResponseAfterToolCall({
              toolCallId,
              depth: depth + 1,
            }),
          ),
        );
      }
    }
  }
}

export const streamNormalInput = createAsyncThunk<
  void,
  {
    legacySlashCommandData?: ToCoreProtocol["llm/streamChat"][0]["legacySlashCommandData"];
    depth?: number;
    /** 0 = normal; 1 = retrying after a detected generation loop */
    loopRetry?: number;
    /** Note for a retry after a turn that stopped short of the work (added to the end of the request) */
    executionNote?: string;
  },
  ThunkApiType
>(
  "chat/streamNormalInput",
  async (
    { legacySlashCommandData, depth = 0, loopRetry = 0, executionNote },
    { dispatch, extra, getState },
  ) => {
    if (process.env.NODE_ENV === "test" && depth > 50) {
      const message = `Max stream depth of ${50} reached in test`;
      console.error(message, JSON.stringify(getState(), null, 2));
      throw new Error(message);
    }
    let state = getState();
    const selectedChatModel = selectSelectedChatModel(state);
    const traceSession = state.session.id;
    const prepStart = performance.now();
    perf.ensure(traceSession);
    perf.count(traceSession, "llmRequests");
    if (loopRetry > 0 || executionNote) perf.count(traceSession, "retries");

    if (!selectedChatModel) {
      throw new Error("No chat model selected");
    }

    // which task this request belongs to (once per user message), before the runtime state starts it
    await taskRequestStarted(
      extra.ideMessenger,
      state.session.id,
      state.session.history,
      state.session.mode !== "chat",
      state.session.mode === "agent" &&
        selectActiveTools(state).some(
          (t) => t.function.name === BuiltInToolNames.UpdatePlan,
        ),
    );
    const resumed = await resumeContext(
      extra.ideMessenger,
      state.session.id,
      state.session.history,
    );
    const asked = lastUserIndex(state.session.history);
    if (resumed && asked >= 0) {
      // part of the user's message, so it stays where it is for the rest of the turn
      const item = state.session.history[asked];
      dispatch(
        updateHistoryItemAtIndex({
          index: asked,
          updates: { contextItems: [...(item.contextItems ?? []), resumed] },
        }),
      );
      state = getState();
    }
    // Agent Runtime State: a step is starting (also folds the tool results of the last step)
    runtimeStepStarted(state.session.id, state.session.history);
    // results that do not hold any more must not be shown as current
    await refreshEvidence(extra.ideMessenger, state.session.id);
    // the edits of the last step as they are in the files now; can wait a moment for a save
    if (hasEditsToInspect(state.session.id)) {
      dispatch(setActive());
      await inspectEdits(
        extra.ideMessenger,
        state.session.id,
        state.session.history,
      );
      if (state.session.streamAborter.signal.aborted) return;
    }
    // Context refresh: files the agent read may have changed under it (user, formatter, tools)
    let outsideNote = "";
    if (state.session.mode === "agent") {
      await checkOutsideChanges(extra.ideMessenger.ide, state.session.id);
      outsideNote = runtimeOutsideNotes(state.session.id);
    }

    const localReasoning =
      selectedChatModel.underlyingProviderName === "openai" &&
      isLocalServer(selectedChatModel.apiBase);
    const turnKey = nudgeKey(state.session.id, state.session.history);
    // what the server can do; one that has not loaded the model yet is asked once more
    if (
      localReasoning &&
      (server?.turn !== turnKey ||
        (server.says?.severalCalls.from === "no answer" && server.asked < 2))
    ) {
      const res = await extra.ideMessenger.request(
        "llm/serverSupport",
        undefined,
      );
      server = {
        turn: turnKey,
        asked: server?.turn === turnKey ? server.asked + 1 : 1,
        says: res.status === "success" ? res.content : undefined,
      };
      if (server.says) serverSays(state.session.id, server.says);
    }
    // the smaller one of what the config says and what the server has
    const contextLength =
      (localReasoning ? server?.says?.contextLength : undefined) ??
      selectedChatModel.contextLength ??
      8192;
    useTokenFactorOf(
      selectedChatModel.title,
      localReasoning ? server?.says?.textFactor : undefined,
    );
    const budget = withReserveFor(
      contextBudget(contextLength, state.config.config.contextBudget),
      contextLength,
      longestAnswer(),
      state.config.config.contextBudget,
    );
    useBudget(state.session.id, budget, contextLength);

    // Get tools and apply model-level overrides (disabled, description, etc.)
    let activeTools = selectActiveTools(state);
    if (selectedChatModel.toolOverrides?.length) {
      const { tools: overriddenTools, errors } = applyToolOverrides(
        activeTools,
        selectedChatModel.toolOverrides,
      );
      activeTools = overriddenTools;
      for (const error of errors) {
        if (!error.fatal) {
          console.warn(`Tool override warning: ${error.message}`);
        }
      }
    }

    // In a small context the list of tools must not take half of it
    activeTools = offeredTools(
      state.session.id,
      state.session.history,
      activeTools,
      (localReasoning ? server?.says?.contextLength : undefined) ??
        selectedChatModel.contextLength,
    );

    // Use the centralized selector to determine if system message tools should be used
    const useNativeTools = state.config.config.experimental
      ?.onlyUseSystemMessageTools
      ? false
      : modelSupportsNativeTools(selectedChatModel);
    const systemToolsFramework = !useNativeTools
      ? new SystemMessageToolCodeblocksFramework()
      : undefined;

    // Nothing new for many calls: the turn ends with an answer from what is known
    const givingUp = giveUpNote(state.session.id);
    if (givingUp) activeTools = [];

    // The extension reads what the task obviously begins with, then the model has its first step
    if (
      ((depth === 0 && !resumed) || itemBegins(state.session.id)) &&
      loopRetry === 0 &&
      !executionNote &&
      !legacySlashCommandData &&
      state.session.mode === "agent" &&
      useNativeTools &&
      !givingUp
    ) {
      const look = await firstLook(
        extra.ideMessenger,
        state.session.id,
        activeTools,
        state.ui.toolSettings,
      );
      if (state.session.streamAborter.signal.aborted) return;
      if (look && getState().session.isStreaming) {
        perf.count(traceSession, "llmRequests", -1);
        const ids = look.calls.map((c) => c.id);
        firstCalls(state.session.id, ids, look.considered);
        dispatch(
          streamUpdate([
            { role: "assistant", content: "", toolCalls: look.calls },
          ]),
        );
        for (const toolCallId of ids)
          dispatch(
            setToolGenerated({ toolCallId, tools: state.config.config.tools }),
          );
        await preprocessToolCalls(
          dispatch,
          extra.ideMessenger,
          selectPendingToolCalls(getState()),
          getState,
        );
        // a path outside the workspace, for example, may need the user after all: then not
        const policies = await evaluateToolPolicies(
          dispatch,
          extra.ideMessenger,
          activeTools,
          selectPendingToolCalls(getState()),
          state.ui.toolSettings,
        );
        for (const { policy, toolCallState } of policies)
          if (policy === "allowedWithPermission")
            dispatch(
              errorToolCall({
                toolCallId: toolCallState.toolCallId,
                output: [
                  {
                    name: "Not run",
                    description: "Needs permission",
                    content:
                      "Not run: this needs the permission of the user. Call it yourself if it is needed.",
                    icon: "problems",
                  },
                ],
              }),
            );
        const pending = selectPendingToolCalls(getState());
        const refused = selectCurrentToolCalls(getState()).filter(
          (tc) => tc.status === "errored",
        );
        for (const tc of refused) dispatch(streamUpdate([toolMessage(tc)]));
        if (pending.length === 0)
          unwrapResult(await dispatch(streamNormalInput({ depth: depth + 1 })));
        await runTogether(pending, async ({ toolCallId }) => {
          unwrapResult(
            await dispatch(
              callToolById({
                toolCallId,
                isAutoApproved: true,
                depth: depth + 1,
              }),
            ),
          );
        });
        return;
      }
    }

    // A workflow is under way: its next steps are known, and no model has to be asked for them
    if (state.session.mode === "agent" && !givingUp && loopRetry === 0) {
      const { history } = getState().session;
      const calls = nextWorkflowCalls(history);
      if (calls) {
        perf.count(traceSession, "llmRequests", -1);
        dispatch(setActive());
        const startHistoryLength = history.length;
        dispatch(
          streamUpdate([
            {
              role: "assistant",
              content: "",
              toolCalls: calls.map((c) => c.call),
            },
          ]),
        );
        for (const { call, problem } of calls)
          if (problem) {
            dispatch(
              setToolGenerated({
                toolCallId: call.id,
                tools: state.config.config.tools,
              }),
            );
            dispatch(
              errorToolCall({
                toolCallId: call.id,
                output: [
                  {
                    name: "Not run",
                    description: "A value is missing",
                    content: problem,
                    icon: "problems",
                  },
                ],
              }),
            );
          }
        await runCallsOfAnswer({
          dispatch,
          extra,
          getState,
          activeTools,
          depth,
          givingUp: false,
          legacySlashCommandData,
          streamAborter: getState().session.streamAborter,
          startHistoryLength,
          startedOnEmptyAssistant: false,
        });
        return;
      }
    }

    // What blocked tasks of a list want to know is asked once nothing else can be done
    const asks =
      state.session.mode === "agent" && !givingUp && loopRetry === 0
        ? ownCalls(state.session.id)
        : undefined;
    if (
      asks &&
      activeTools.some((t) => t.function.name === BuiltInToolNames.AskUser)
    ) {
      perf.count(traceSession, "llmRequests", -1);
      dispatch(setActive());
      const startHistoryLength = getState().session.history.length;
      dispatch(
        streamUpdate([{ role: "assistant", content: "", toolCalls: asks }]),
      );
      await runCallsOfAnswer({
        dispatch,
        extra,
        getState,
        activeTools,
        depth,
        givingUp: false,
        legacySlashCommandData,
        streamAborter: getState().session.streamAborter,
        startHistoryLength,
        startedOnEmptyAssistant: false,
      });
      return;
    }

    // Construct completion options
    let completionOptions: LLMFullCompletionOptions = {};
    if (useNativeTools && activeTools.length > 0) {
      completionOptions = {
        tools: activeTools,
      };
    }

    completionOptions = buildReasoningCompletionOptions(
      completionOptions,
      state.session.hasReasoningEnabled,
      selectedChatModel,
    );

    if (loopRetry > 0 || executionNote) {
      // Retry after a loop or an analysis-only ending: no reasoning, and tell the model to act.
      completionOptions = {
        ...completionOptions,
        reasoning: false,
        reasoningBudgetTokens: undefined,
      };
    }

    // The system message stays identical across the steps of a turn, so llama.cpp can keep the
    // processed prompt prefix. Notes that change per step go to the end of the request instead.
    const baseSystemMessage =
      getBaseSystemMessage(state.session.mode, selectedChatModel, activeTools) +
      (state.session.mode === "agent"
        ? await getTurnMemoryHint(
            state.session.id,
            state.session.history,
            extra.ideMessenger.ide,
            activeTools,
          )
        : "") +
      (state.session.mode === "agent" ? selectCouncilNote(state) : "");

    const replacedOutputs = () => {
      const { id, history } = getState().session;
      return new Map([
        ...condensedOutputs(id),
        ...selectStubbedToolOutputs(id, history, contextLength),
      ]);
    };
    const tailNote = (replaced: ReadonlyMap<string, string>) => {
      const { id, history } = getState().session;
      const note =
        state.session.mode === "chat" ? "" : taskNote(id, history, replaced);
      return (
        (state.session.mode === "agent" && !hasItems(id)
          ? executionNotes(state.session.history)
          : "") +
        // after an interrupted or failed task: what is known about it, once (see runtimeState)
        (state.session.mode === "agent" && peekRecoveryNote(state.session.id)
          ? `\n\n${peekRecoveryNote(state.session.id)}`
          : "") +
        (outsideNote ? `\n\n${outsideNote}` : "") +
        (note ? `\n\n${note}` : "") +
        (state.session.mode === "agent" ? workflowNote(history) : "") +
        (loopRetry > 0 ? LOOP_RETRY_NOTE : "") +
        (executionNote ?? "") +
        (givingUp ?? "")
      );
    };

    const systemMessage = systemToolsFramework
      ? addSystemMessageToolsToSystemMessage(
          systemToolsFramework,
          baseSystemMessage,
          activeTools,
        )
      : baseSystemMessage;

    const support = localReasoning ? server?.says : undefined;
    if (support && useNativeTools && activeTools.length > 0) {
      // set by the user it is in the request already
      if (support.severalCalls.from === "template" && support.severalCalls.on)
        completionOptions = { ...completionOptions, parallelToolCalls: true };
      const limit = support.thinkingBudget
        ? thinkingLimit(state.session.id, state.session.history)
        : undefined;
      if (limit !== undefined)
        completionOptions = {
          ...completionOptions,
          thinkingBudgetTokens: limit,
        };
    }
    // With reasoning dropped where the user says something, everything after the first message would
    // have to be processed again. Decided once per message, so a turn does not change in the middle.
    const thought = state.session.history
      .slice(0, Math.max(0, asked))
      .some((h) => h.message.role === "thinking" || !!h.reasoning?.text);
    if (localReasoning && thought && reasoningKept?.turn !== turnKey) {
      const res = await extra.ideMessenger.request(
        "llm/takesNoteAfterResults",
        { reasoning: true },
      );
      reasoningKept = {
        turn: turnKey,
        kept: res.status === "success" && res.content === true,
      };
    }
    const keepsReasoning =
      thought && reasoningKept?.turn === turnKey && reasoningKept.kept;
    let appliedRules: RuleMetadata[] = [];
    /** Builds the request from the conversation as it is now and lets core fit it. */
    const prepare = async () => {
      const { history } = getState().session;
      const replaced = replacedOutputs();
      // `top` exists to be compared with: the state changes with every step, and there it has the
      // server process everything after it again
      const note = tailNote(replaced);
      const atTop = budget.statePlace === "top";
      const built = constructMessages(
        (state.session.mode === "chat"
          ? history
          : historyAsSent(getState().session.id, history)
        ).map((item) => {
          const { id: _, ...messageWithoutId } = item.message as ChatMessage & {
            id?: string;
          };
          return { ...item, message: messageWithoutId };
        }),
        atTop ? `${systemMessage}${note}` : systemMessage,
        state.config.config.rules,
        state.ui.ruleSettings,
        systemToolsFramework,
        replaced,
        localReasoning,
        recentStepsFrom(getState().session.id),
        keepsReasoning,
      );
      appliedRules = built.appliedRules;
      // TODO parallel tool calls will cause issues with this
      // because there will be multiple tool messages, so which one should have applied rules?
      dispatch(
        setAppliedRulesAtIndex({
          index: built.appliedRuleIndex,
          appliedRules,
        }),
      );
      dispatch(setActive());
      dispatch(setInlineErrorMessage(undefined));
      const res = await extra.ideMessenger.request("llm/compileChat", {
        messages: atTop ? built.messages : appendTailNote(built.messages, note),
        options: completionOptions,
      });
      if (res.status === "success") {
        dispatch(setIsPruned(res.content.didPrune));
        dispatch(setContextPercentage(res.content.contextPercentage));
      }
      return { res, replaced, note: atTop ? "" : note };
    };
    /** What no shortening can change: system message, rules and tools. */
    const fixedTokens = () => {
      if (prepared.res.status !== "success") return 0;
      const system = prepared.res.content.compiledChatMessages
        .filter((m) => m.role === "system")
        .map((m) => renderChatMessage(m))
        .join("\n");
      return Math.max(
        0,
        Math.round(
          estimateTokens(system, tokenFactor()) +
            toolTokens(useNativeTools ? activeTools : []) * tokenFactor() +
            extraTokens(),
        ),
      );
    };
    /** Shortens old results, all of them at once and well below the limit, not a few per step. */
    const makeRoom = (
      wanted: number,
      needed: number,
      limits: CondenseLimits = {},
    ) => {
      const { id, history } = getState().session;
      const n = condense(
        id,
        history,
        { wanted, needed },
        condenseHelp(id, history),
        selectStubbedToolOutputs(id, history, contextLength),
        limits,
      );
      taskCompacted(id, "condensed", n);
      return n > 0;
    };

    perf.stage(traceSession, "prep", performance.now() - prepStart);
    const compileStart = performance.now();
    let prepared = await prepare();
    // the results of the last step alone are too long
    if (
      prepared.res.status === "error" &&
      prepared.res.error.includes("Not enough context") &&
      makeRoom(contextLength / 2, contextLength / 2, { protect: 0 })
    )
      prepared = await prepare();
    useRoom(state.session.id, contextLength - budget.reserve - fixedTokens());
    if (loopRetry === 0 && prepared.res.status === "success") {
      const fitted = budget.on("masking")
        ? await fitToBudget({
            budget,
            contextLength,
            fixed: fixedTokens(),
            recorded: budget.on("compaction") && !!ledgerIdOf(state.session.id),
            prepared,
            prepare,
            tokens: (p) =>
              p.res.status === "success"
                ? {
                    needed: requestTokens(
                      p.res.content.tokens?.needed ??
                        p.res.content.contextPercentage * contextLength,
                    ),
                    pruned: p.res.content.didPrune,
                  }
                : undefined,
            makeRoom,
            compact: async (least) => {
              const { history } = getState().session;
              const keepSteps =
                least < KEEP_RECENT_ASSISTANT_STEPS
                  ? least
                  : stepsThatFit(
                      history,
                      replacedOutputs(),
                      (contextLength - budget.reserve - fixedTokens()) *
                        KEPT_BY_COMPACTION,
                    );
              if (
                keepSteps < KEEP_RECENT_ASSISTANT_STEPS &&
                pickCompactionIndex(history, keepSteps) === undefined
              )
                return false;
              const done = unwrapResult(
                await dispatch(
                  autoCompact({
                    recorded: budget.on("compaction"),
                    keepSteps,
                  }),
                ),
              );
              if (done) taskCompacted(state.session.id, "compactions");
              return done;
            },
            plan: () => compactionPlan(state.session.id),
            boundary: () => takeFreshStart(state.session.id),
            stopped: () => getState().session.streamAborter.signal.aborted,
          })
        : await formerly();
      if (!fitted) return;
      prepared = fitted;
    }
    /** As it was before there was a budget: only from 70% on, down to 50%. */
    async function formerly() {
      for (let i = 0; i < 3 && prepared.res.status === "success"; i++) {
        const { didPrune, contextPercentage, tokens } = prepared.res.content;
        if (!shouldCompact({ contextPercentage, didPrune })) break;
        const over = (share: number) =>
          tokens
            ? tokens.needed - tokens.available * share
            : contextLength * (COMPACTION_THRESHOLD - CONDENSE_TO);
        if (!makeRoom(over(CONDENSE_TO), over(COMPACTION_THRESHOLD))) {
          if (!unwrapResult(await dispatch(autoCompact()))) break;
          taskCompacted(state.session.id, "compactions");
        }
        if (getState().session.streamAborter.signal.aborted) return undefined;
        prepared = await prepare();
      }
      return prepared;
    }
    const precompiledRes = prepared.res;
    perf.stage(traceSession, "compile", performance.now() - compileStart);
    const waitStart = performance.now();

    if (precompiledRes.status === "error") {
      if (precompiledRes.error.includes("Not enough context")) {
        dispatch(setInlineErrorMessage("out-of-context"));
        dispatch(setInactive());
        return;
      } else {
        throw new Error(precompiledRes.error);
      }
    }

    const { compiledChatMessages, didPrune, contextPercentage, tokens } =
      precompiledRes.content;
    perf.count(traceSession, "promptChars", approxChars(compiledChatMessages));
    const modelTitle = selectedChatModel.title;
    const requestMessages =
      budget.statePlace === "message" ||
      (budget.statePlace === "auto" && statePlaceOf(modelTitle) === "message")
        ? noteInOwnMessage(compiledChatMessages, prepared.note)
        : compiledChatMessages;
    const stateApart = requestMessages !== compiledChatMessages;
    requestCompiled(
      state.session.id,
      compiledChatMessages,
      prepared.replaced,
      {
        trimmed: didPrune,
        tokens: tokens
          ? Math.min(
              tokens.needed,
              Math.round(contextPercentage * tokens.available),
            )
          : 0,
        share: contextPercentage,
      },
      getState().session.history,
      { tools: activeTools, counted: tokens?.needed ?? 0, stateApart },
    );

    // the recovery note is part of the request that is about to be sent
    consumeRecoveryNote(state.session.id);

    perf.stage(traceSession, "wait", performance.now() - waitStart);
    perf.stepStart(traceSession); // the gap since the previous model step ended, if there was one
    const start = Date.now();
    const streamAborter = state.session.streamAborter;
    const startHistoryLength = state.session.history.length;
    const lastAtStart = state.session.history.at(-1);
    const startedOnEmptyAssistant =
      lastAtStart?.message.role === "assistant" &&
      !lastAtStart.message.content &&
      !lastAtStart.reasoning;
    const loopGuard = new LoopGuard(LoopGuard.thinkingCapChars(contextLength));
    const guardAborter = new AbortController();
    const forwardAbort = () => guardAborter.abort();
    streamAborter.signal.addEventListener("abort", forwardAbort);
    // state updates at most every 50 ms instead of once per token (see ChunkBatcher)
    const batcher = new ChunkBatcher((batch) => {
      // The flush timer can fire after the user pressed stop (cancelStream has already cleared
      // dangling messages by then). Text and tool-call fragments that were still waiting never
      // reached the screen; delivering them now would append to a conversation that was just
      // cleaned up.
      if (!getState().session.isStreaming) return;
      const t = performance.now();
      dispatch(streamUpdate(batch));
      perf.stage(traceSession, "reduce", performance.now() - t);
    });
    const requestSentAt = performance.now();
    let firstChunkAt: number | undefined;
    let written: number | undefined;
    try {
      let gen = extra.ideMessenger.llmStreamChat(
        {
          completionOptions,
          title: selectedChatModel.title,
          messages: requestMessages,
          legacySlashCommandData,
          messageOptions: { precompiled: true },
        },
        guardAborter.signal,
      );
      if (systemToolsFramework && activeTools.length > 0) {
        gen = interceptSystemToolCalls(
          gen,
          streamAborter,
          systemToolsFramework,
        );
      }

      let next = await gen.next();
      while (!next.done) {
        if (!getState().session.isStreaming) {
          batcher.cancel();
          dispatch(abortStream());
          break;
        }

        if (firstChunkAt === undefined) {
          firstChunkAt = performance.now();
          perf.stage(traceSession, "ttft", firstChunkAt - requestSentAt);
        }
        const usage = next.value
          .map((m) => (m.role === "assistant" ? m.usage : undefined))
          .find(Boolean);
        if (usage) {
          const cached = usage.promptTokensDetails?.cachedTokens;
          written = usage.completionTokens;
          serverAnswered(
            state.session.id,
            usage.promptTokens,
            cached,
            firstChunkAt - requestSentAt,
          );
          if (budget.statePlace === "auto")
            void cacheReported(
              modelTitle,
              {
                tokens: usage.promptTokens,
                cached,
                state: estimateTokens(prepared.note, tokenFactor()),
                apart: stateApart,
              },
              async () => {
                const res = await extra.ideMessenger.request(
                  "llm/takesNoteAfterResults",
                  {
                    reasoning: compiledChatMessages.some(
                      (m) => m.role === "thinking" && !!m.content,
                    ),
                  },
                );
                return res.status === "success" && res.content === true;
              },
            );
        }
        // a message with nothing but the count is not part of the answer
        const said = next.value.filter(
          (m) => !(m.role === "assistant" && m.usage && !m.content),
        );
        if (said.length > 0) batcher.push(said);
        for (const m of next.value) {
          const text = typeof m.content === "string" ? m.content : "";
          if (m.role === "thinking" || m.role === "assistant") {
            loopGuard.feed(
              m.role === "thinking" ? "thinking" : "content",
              text,
            );
          }
        }
        if (loopGuard.tripped) {
          guardAborter.abort();
          break;
        }
        next = await gen.next();
      }
      batcher.flush();
      perf.stepEnd(traceSession);
      taskModelTime(state.session.id, performance.now() - requestSentAt);
      if (firstChunkAt !== undefined) {
        const ms = performance.now() - firstChunkAt;
        perf.stage(traceSession, "generate", ms);
        if (written) serverWrote(state.session.id, written, ms);
      } else {
        // no chunk at all: the whole wait counts as waiting for the model
        perf.stage(traceSession, "ttft", performance.now() - requestSentAt);
      }
      perf.count(traceSession, "streamChunks", batcher.chunks);
      perf.count(traceSession, "streamFlushes", batcher.flushes);

      // Attach prompt log and end thinking for reasoning models
      if (next.done && next.value) {
        dispatch(addPromptCompletionPair([next.value]));

        try {
          extra.ideMessenger.post("devdata/log", {
            name: "chatInteraction",
            data: {
              prompt: next.value.prompt,
              completion: next.value.completion,
              modelProvider: selectedChatModel.underlyingProviderName,
              modelName: selectedChatModel.title,
              modelTitle: selectedChatModel.title,
              sessionId: state.session.id,
              ...(!!activeTools.length && {
                tools: activeTools.map((tool) => tool.function.name),
              }),
              ...(appliedRules.length > 0 && {
                rules: appliedRules.map((rule) => ({
                  id: getRuleId(rule),
                  slug: rule.slug,
                })),
              }),
            },
          });
        } catch (e) {
          console.error("Failed to send dev data interaction log", e);
        }
      }
    } catch (e) {
      if (
        stateApart &&
        firstChunkAt === undefined &&
        /template|role|alternat/i.test(String(e))
      )
        stateMessageRefused(modelTitle);
      // what arrived before an error is shown, as before; after a stop it is dropped
      if (getState().session.isStreaming) batcher.flush();
      else batcher.cancel();
      const toolCallsToCancel = selectCurrentToolCalls(getState());
      if (
        toolCallsToCancel.length > 0 &&
        e instanceof Error &&
        e.message.toLowerCase().includes("premature close")
      ) {
        for (const tc of toolCallsToCancel) {
          dispatch(
            errorToolCall({
              toolCallId: tc.toolCallId,
              output: [
                {
                  name: "Tool Call Error",
                  description: "Premature Close",
                  content: `"Premature Close" error: this tool call was aborted mid-stream because the arguments took too long to stream or there were network issues. Please re-attempt by breaking the operation into smaller chunks or trying something else`,
                  icon: "problems",
                },
              ],
            }),
          );
        }
      } else {
        throw e;
      }
    }

    streamAborter.signal.removeEventListener("abort", forwardAbort);

    if (loopGuard.tripped && !streamAborter.signal.aborted) {
      dispatch(discardPartialStream(startHistoryLength));
      if (loopRetry < 1) {
        unwrapResult(
          await dispatch(
            streamNormalInput({
              legacySlashCommandData,
              depth,
              loopRetry: loopRetry + 1,
            }),
          ),
        );
        return;
      }
      throw new Error(
        loopGuard.tripped === "thinking-cap"
          ? "The model kept reasoning without acting, even after a retry. Try rephrasing, or lower the reasoning budget on the server (--reasoning-budget)."
          : "The model got stuck repeating itself, even after a retry. Try rephrasing or start from a smaller step.",
      );
    }

    await runCallsOfAnswer({
      dispatch,
      extra,
      getState,
      activeTools,
      depth,
      givingUp: !!givingUp,
      legacySlashCommandData,
      streamAborter,
      startHistoryLength,
      startedOnEmptyAssistant,
    });
  },
);
