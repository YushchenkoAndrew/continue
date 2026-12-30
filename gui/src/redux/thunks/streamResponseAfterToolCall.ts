import { createAsyncThunk, unwrapResult } from "@reduxjs/toolkit";
import { ChatMessage, ToolCallState } from "core";
import { renderContextItems } from "core/util/messageContent";
import { perf } from "core/util/perfTrace";
import { selectCurrentToolCalls } from "../selectors/selectToolCalls";
import {
  ChatHistoryItemWithMessageId,
  resetNextCodeBlockToApplyIndex,
  streamUpdate,
} from "../slices/sessionSlice";
import { recordFileKnowledge } from "../../util/staleFileGuard";
import { ThunkApiType } from "../store";
import { streamNormalInput } from "./streamNormalInput";
import { streamThunkWrapper } from "./streamThunkWrapper";

/**
 * Determines if we should continue streaming based on tool call completion status.
 */
function areAllToolsDoneStreaming(
  assistantMessage: ChatHistoryItemWithMessageId,
  continueAfterToolRejection: boolean | undefined,
  answered: ReadonlySet<string>,
): boolean {
  // This might occur because of race conditions, if so, the tools are completed
  if (!assistantMessage.toolCallStates) {
    return true;
  }

  // Only continue if all tool calls are complete, and their results are in the conversation. Several
  // calls can end at the same moment; the one whose result comes last goes on, and no other.
  const completedToolCalls = assistantMessage.toolCallStates.filter(
    (tc) =>
      ((tc.status === "done" || tc.status === "errored") &&
        answered.has(tc.toolCallId)) ||
      (continueAfterToolRejection && tc.status === "canceled"),
  );

  return completedToolCalls.length === assistantMessage.toolCallStates.length;
}

export const toolMessage = (call: ToolCallState): ChatMessage => ({
  role: "tool",
  content: renderContextItems(call.output ?? []),
  toolCallId: call.toolCallId,
});

export const streamResponseAfterToolCall = createAsyncThunk<
  void,
  { toolCallId: string; depth?: number },
  ThunkApiType
>(
  "chat/streamAfterToolCall",
  async ({ toolCallId, depth = 0 }, { dispatch, extra, getState }) => {
    await dispatch(
      streamThunkWrapper(async () => {
        const state = getState();
        const currentToolCalls = selectCurrentToolCalls(state);
        const toolCallState = currentToolCalls.find(
          (tc) => tc.toolCallId === toolCallId,
        );

        if (!toolCallState) {
          return; // in cases where edit tool is cancelled mid apply, this will be triggered
        }

        const resultStart = performance.now();

        // Remember what the model now knows about the file, for the stale-file guard
        if (toolCallState.status === "done") {
          await recordFileKnowledge(
            extra.ideMessenger.ide,
            state.session.id,
            toolCallState.toolCall.function.name,
            toolCallState.parsedArgs,
            toolCallId,
          );
        }

        dispatch(resetNextCodeBlockToApplyIndex());

        // Create and dispatch the tool message
        dispatch(streamUpdate([toolMessage(toolCallState)]));

        perf.stage(
          state.session.id,
          "toolResult",
          performance.now() - resultStart,
        );

        // Check if we should continue streaming based on tool call completion
        const history = getState().session.history;
        const assistantMessage = history.findLast(
          (item) =>
            item.message.role === "assistant" &&
            item.toolCallStates?.some((tc) => tc.toolCallId === toolCallId),
        );

        if (
          assistantMessage &&
          areAllToolsDoneStreaming(
            assistantMessage,
            state.config.config.ui?.continueAfterToolRejection,
            new Set(
              history.flatMap((h) =>
                h.message.role === "tool" ? [h.message.toolCallId] : [],
              ),
            ),
          )
        ) {
          unwrapResult(await dispatch(streamNormalInput({ depth: depth + 1 })));
        }
      }),
    );
  },
);
