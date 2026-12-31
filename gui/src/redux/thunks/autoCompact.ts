import { createAsyncThunk } from "@reduxjs/toolkit";
import { agentStateBlock } from "core/util/runtimeState";
import { foldRuntime } from "../../util/agentRuntime";
import {
  carriedEvidence,
  contextOf,
  recordedConversation,
} from "../../util/taskExecution";
import {
  briefProblem,
  buildCompactionPrompt,
  finalizeSummary,
  KEEP_RECENT_ASSISTANT_STEPS,
  pickCompactionIndex,
} from "../../util/autoCompaction";
import {
  setCompactionLoading,
  updateHistoryItemAtIndex,
} from "../slices/sessionSlice";
import { selectSelectedChatModel } from "../slices/configSlice";
import { ThunkApiType } from "../store";

// One compaction per history length: prevents compaction loops when the kept
// steps themselves are already large.
const compactedAt = new Map<string, string>();

/**
 * Replaces the older conversation. Where there is a task, by what is recorded of it: that takes no
 * model and cannot be wrong about what was done. Only without one does the model write a brief.
 * Either is checked first; if it does not hold up, the conversation stays as it is.
 *
 * Returns true when the caller should rebuild the prompt.
 */
export const autoCompact = createAsyncThunk<
  boolean,
  { recorded?: boolean; keepSteps?: number } | void,
  ThunkApiType
>("chat/autoCompact", async (options, { dispatch, getState, extra }) => {
  const { recorded = false, keepSteps = KEEP_RECENT_ASSISTANT_STEPS } =
    options || {};
  const state = getState();
  const model = selectSelectedChatModel(state);
  const history = state.session.history;
  const sessionId = state.session.id;
  if (!model) return false;
  const attempt = `${history.length}/${keepSteps}`;
  if (compactedAt.get(sessionId) === attempt) return false;

  const idx = pickCompactionIndex(history, keepSteps);
  if (idx === undefined) return false;
  compactedAt.set(sessionId, attempt);
  const replaceWith = (conversationSummary: string) =>
    dispatch(
      updateHistoryItemAtIndex({
        index: idx,
        updates: { conversationSummary },
      }),
    );

  const record = recorded
    ? recordedConversation(sessionId, history, idx)
    : undefined;
  if (record) {
    if (record.problem) {
      console.warn(`The conversation was not compacted: ${record.problem}`);
      return false;
    }
    record.use();
    replaceWith(record.text);
    return true;
  }

  dispatch(setCompactionLoading({ index: idx, loading: true }));
  try {
    const prompt = buildCompactionPrompt(
      history,
      idx,
      contextOf(sessionId) ?? model.contextLength ?? 8192,
    );
    const res = await extra.ideMessenger.request("llm/complete", {
      prompt,
      title: model.title,
      completionOptions: { temperature: 0.2, maxTokens: 900 },
    });
    if (res.status !== "success" || !res.content?.trim()) return false;
    const problem = recorded
      ? briefProblem(res.content, history, idx)
      : undefined;
    if (problem) {
      console.warn(`The conversation was not compacted: ${problem}`);
      return false;
    }
    replaceWith(
      finalizeSummary(
        res.content,
        history,
        idx,
        agentStateBlock(foldRuntime(sessionId, history)),
        carriedEvidence(sessionId, history, idx),
      ),
    );
    return true;
  } catch (e) {
    console.warn("Auto-compaction failed", e);
    return false;
  } finally {
    dispatch(setCompactionLoading({ index: idx, loading: false }));
  }
});
