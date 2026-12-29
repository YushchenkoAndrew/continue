import { createAsyncThunk, unwrapResult } from "@reduxjs/toolkit";
import {
  IDE,
  LLMFullCompletionOptions,
  ModelDescription,
  RuleMetadata,
} from "core";
import { contextBudget } from "core/util/contextBudget";
import { memoryPaths } from "core/tools/memory/memoryStore";
import { getRuleId } from "core/llm/rules/getSystemMessageWithRules";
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
  requestTokens,
  tokenFactor,
  useTokenFactorOf,
} from "../../util/tokenFactor";
import {
  COMPACTION_THRESHOLD,
  CONDENSE_TO,
  KEEP_RECENT_ASSISTANT_STEPS,
  pickCompactionIndex,
  shouldCompact,
} from "../../util/autoCompaction";
import {
  changedEarlier,
  compactionPlan,
  condenseHelp,
  endOfTurnProblem,
  giveUpNote,
  hasEditsToInspect,
  inspectEdits,
  ledgerIdOf,
  refreshEvidence,
  requestCompiled,
  serverAnswered,
  resumeContext,
  taskCompacted,
  taskModelTime,
  taskNote,
  taskRequestStarted,
  taskTurnEnded,
  useBudget,
} from "../../util/taskExecution";
import { terminalGitRedirect } from "../../util/terminalGitRedirect";
import { checkOutsideChanges } from "../../util/contextRefresh";
import { selectActiveTools } from "../selectors/selectActiveTools";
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
import { RootState, ThunkApiType } from "../store";
import { constructMessages } from "../util/constructMessages";
import {
  executionNotes,
  executionNudge,
  MAX_EXECUTION_NUDGES,
  unearnedCompletion,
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
import { callToolById } from "./callToolById";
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

    const budget = contextBudget(
      selectedChatModel.contextLength,
      state.config.config.contextBudget,
    );
    useBudget(
      state.session.id,
      budget,
      selectedChatModel.contextLength ?? 8192,
    );
    useTokenFactorOf(selectedChatModel.title);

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
        ...selectStubbedToolOutputs(
          id,
          history,
          selectedChatModel.contextLength ?? 8192,
        ),
      ]);
    };
    const tailNote = (replaced: ReadonlyMap<string, string>) => {
      const { id, history } = getState().session;
      const note =
        state.session.mode === "chat" ? "" : taskNote(id, history, replaced);
      return (
        (state.session.mode === "agent"
          ? executionNotes(state.session.history)
          : "") +
        // after an interrupted or failed task: what is known about it, once (see runtimeState)
        (state.session.mode === "agent" && peekRecoveryNote(state.session.id)
          ? `\n\n${peekRecoveryNote(state.session.id)}`
          : "") +
        (outsideNote ? `\n\n${outsideNote}` : "") +
        (note ? `\n\n${note}` : "") +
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

    const localReasoning =
      selectedChatModel.underlyingProviderName === "openai" &&
      isLocalServer(selectedChatModel.apiBase);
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
        history.map((item) => {
          const { id, ...messageWithoutId } = item.message;
          return { ...item, message: messageWithoutId };
        }),
        atTop ? `${systemMessage}${note}` : systemMessage,
        state.config.config.rules,
        state.ui.ruleSettings,
        systemToolsFramework,
        replaced,
        localReasoning,
        recentStepsFrom(getState().session.id),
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
    const contextLength = selectedChatModel.contextLength ?? 8192;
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
        condenseHelp(id),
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
    if (loopRetry === 0 && prepared.res.status === "success") {
      const fitted = budget.on("masking")
        ? await fitToBudget({
            budget,
            contextLength,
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
            compact: async (keepSteps) => {
              const { history } = getState().session;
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
    const loopGuard = new LoopGuard(
      LoopGuard.thinkingCapChars(selectedChatModel.contextLength),
    );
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
        perf.stage(traceSession, "generate", performance.now() - firstChunkAt);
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

    // Tool call sequence:
    // 1. Mark generating tool calls as generated
    const state1 = getState();
    if (streamAborter.signal.aborted || !state1.session.isStreaming) {
      return;
    }
    const originalToolCalls = selectCurrentToolCalls(state1);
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

    // 2. Pre-process args to catch invalid args before checking policies
    const state2 = getState();
    if (streamAborter.signal.aborted || !state2.session.isStreaming) {
      return;
    }
    const generatedCalls2 = selectPendingToolCalls(state2);
    await preprocessToolCalls(dispatch, extra.ideMessenger, generatedCalls2);

    // 2b. A plan step for an edit may not be marked done before anything was changed
    for (const tc of selectPendingToolCalls(getState()).filter(
      (c) => c.toolCall.function?.name === BuiltInToolNames.UpdatePlan,
    )) {
      const { id, history } = getState().session;
      const problem = changedEarlier(id, history)
        ? undefined // judged from the task instead, see provenPlan in taskExecution
        : unearnedCompletion(history, tc.parsedArgs);
      if (problem) {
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

    // 2c. Chat offers only the Git tools: anything else the model names is not run
    // 2d. Git inspection goes to the git_* tools, not to a terminal the user has to approve
    for (const tc of selectPendingToolCalls(getState())) {
      const name = tc.toolCall.function.name;
      let refusal: { name: string; description: string } | undefined;
      let content: string | undefined;
      if (
        state1.session.mode === "chat" &&
        !activeTools.some((t) => t.function.name === name)
      ) {
        refusal = { name: "Tool not available", description: "Chat mode" };
        content = `${name} is not available in Chat mode. Answer with the tools you have, or tell the user to switch to Agent mode.`;
      } else if (name === BuiltInToolNames.RunTerminalCommand) {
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
        const key = nudgeKey(state1.session.id, getState().session.history);
        const used = executionNudges.get(key) ?? 0;
        const ended = getState().session.history;
        const note =
          executionNudge(ended, used) ??
          (used < MAX_EXECUTION_NUDGES
            ? endOfTurnProblem(
                state1.session.id,
                ended
                  .slice(startHistoryLength - 1)
                  .filter((h) => h.message.role === "assistant")
                  .map((h) => renderChatMessage(h.message))
                  .join("\n"),
              )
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
      const builtInReadonlyAutoApproved = autoApprovedPolicies.filter(
        ({ toolCallState }) =>
          toolCallState.tool?.group === BUILT_IN_GROUP_NAME &&
          toolCallState.tool?.readonly,
      );

      if (builtInReadonlyAutoApproved.length > 0) {
        const state4 = getState();
        if (streamAborter.signal.aborted || !state4.session.isStreaming) {
          return;
        }
        await Promise.all(
          builtInReadonlyAutoApproved.map(async ({ toolCallState }) => {
            unwrapResult(
              await dispatch(
                callToolById({
                  toolCallId: toolCallState.toolCallId,
                  isAutoApproved: true,
                  depth: depth + 1,
                }),
              ),
            );
          }),
        );
      }

      dispatch(setInactive());
      runtimeTurnEnded(
        state1.session.id,
        getState().session.history,
        "approval",
      );
      taskTurnEnded(state1.session.id, "approval");
    } else {
      // auto stream cases increase thunk depth by 1 for debugging
      const state4 = getState();
      const generatedCalls4 = selectPendingToolCalls(state4);
      if (streamAborter.signal.aborted || !state4.session.isStreaming) {
        return;
      }
      if (generatedCalls4.length > 0) {
        await Promise.all(
          generatedCalls4.map(async ({ toolCallId }) => {
            unwrapResult(
              await dispatch(
                callToolById({
                  toolCallId,
                  isAutoApproved: true,
                  depth: depth + 1,
                }),
              ),
            );
          }),
        );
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
  },
);
