import { createAsyncThunk } from "@reduxjs/toolkit";
import { ApplyState, ApplyToFilePayload } from "core";
import {
  APPLY_CONFLICT,
  APPLY_DECLINED,
  EDIT_MODE_STREAM_ID,
} from "core/edit/constants";
import { foldRuntime } from "../../util/agentRuntime";
import {
  captureBaseline,
  discardRefresh,
  refreshAfterAccept,
} from "../../util/contextRefresh";
import { logAgentModeEditOutcome } from "../../util/editOutcomeLogger";
import {
  selectApplyStateByToolCallId,
  selectToolCallById,
} from "../selectors/selectToolCalls";
import { updateEditStateApplyState } from "../slices/editState";
import {
  acceptToolCall,
  cancelToolCall,
  errorToolCall,
  updateApplyState,
  updateToolCallOutput,
} from "../slices/sessionSlice";
import {
  abortMultiFileApply,
  nextMultiFileApply,
  takeMultiFileSummary,
} from "../../util/clientTools/multiFileApply";
import { ThunkApiType } from "../store";
import { findToolCallById, logToolUsage } from "../util";
import { taskRefOfToolCall } from "../../util/taskRef";
import { exitEdit } from "./edit";
import { perf } from "core/util/perfTrace";
import { noteProposal, watchQuestion } from "../../util/proposedEdits";
import { streamResponseAfterToolCall } from "./streamResponseAfterToolCall";

export const handleApplyStateUpdate = createAsyncThunk<
  void,
  ApplyState,
  ThunkApiType
>(
  "apply/handleStateUpdate",
  async (applyState, { dispatch, getState, extra }) => {
    if (applyState.streamId === EDIT_MODE_STREAM_ID) {
      dispatch(updateEditStateApplyState(applyState));

      if (applyState.status === "closed") {
        const toolCallState = findToolCallById(
          getState().session.history,
          applyState.toolCallId!,
        );
        if (toolCallState) {
          logToolUsage(toolCallState, true, true, extra.ideMessenger);
        }
        void dispatch(exitEdit({}));
      }
    } else {
      // chat or agent
      dispatch(updateApplyState(applyState));

      // Handle apply status updates - use toolCallId from event payload
      if (applyState.toolCallId) {
        if (applyState.status === "done") {
          perf.editReady(getState().session.id, applyState.toolCallId);
        }
        // every block of the diff was rejected in the editor: the same as rejecting it here
        if (
          applyState.status === "closed" &&
          applyState.outcome === "rejected"
        ) {
          dispatch(cancelToolCall({ toolCallId: applyState.toolCallId }));
        }

        const toolCallState = findToolCallById(
          getState().session.history,
          applyState.toolCallId,
        );

        if (
          applyState.status === "done" &&
          toolCallState?.toolCall.function.name &&
          getState().ui.toolSettings[toolCallState.toolCall.function.name] ===
            "allowedWithoutPermission"
        ) {
          extra.ideMessenger.post("acceptDiff", {
            streamId: applyState.streamId,
            filepath: applyState.filepath,
          });
        }

        if (applyState.status === "closed") {
          if (toolCallState) {
            const accepted = toolCallState.status !== "canceled";

            // Multi-file edits (apply_patch, rename_symbol): review the next file
            // before the tool call is considered complete.
            if (accepted && toolCallState.status !== "errored") {
              const next = nextMultiFileApply(applyState.toolCallId);
              if (next) {
                const done =
                  getState().session.codeBlockApplyStates.states.find(
                    (s) => s.streamId === applyState.streamId,
                  );
                // this file is done: refresh what depends on it before the next file is reviewed
                await refreshAfterAccept({
                  ide: extra.ideMessenger.ide,
                  ideMessenger: extra.ideMessenger,
                  sessionId: getState().session.id,
                  toolCallId: applyState.toolCallId,
                  streamId: applyState.streamId,
                  filepath: done?.filepath ?? applyState.filepath ?? "",
                  before: done?.originalFileContent,
                  after: done?.fileContent,
                  final: false,
                });
                void dispatch(applyForEditTool(next));
                return;
              }
            } else {
              abortMultiFileApply(applyState.toolCallId);
            }

            logToolUsage(toolCallState, accepted, true, extra.ideMessenger);
            if (!accepted) {
              // a rejected edit: record the decision now, nothing else will run to fold it
              foldRuntime(getState().session.id, getState().session.history);
              discardRefresh(applyState.toolCallId, applyState.streamId);
            }

            // Log edit outcome for Agent Mode
            const newApplyState =
              getState().session.codeBlockApplyStates.states.find(
                (s) => s.streamId === applyState.streamId,
              );
            const newState = getState();
            if (newApplyState) {
              void logAgentModeEditOutcome(
                newState.session.history,
                newState.config.config,
                toolCallState,
                newApplyState,
                accepted,
                extra.ideMessenger,
              );
            }

            if (accepted) {
              if (toolCallState.status !== "errored") {
                // Context refresh: what this edit changed and what may now be outdated
                const partialNote =
                  applyState.outcome === "partial"
                    ? [
                        {
                          name: "Partly Applied",
                          content: `The user accepted only some of the proposed changes to ${applyState.filepath}; the others were rejected. Read the file again before editing it, and do not reapply the rejected changes unless asked.`,
                          description: "Some changes were rejected",
                          hidden: false,
                        },
                      ]
                    : [];
                const refreshNote = await refreshAfterAccept({
                  ide: extra.ideMessenger.ide,
                  ideMessenger: extra.ideMessenger,
                  sessionId: getState().session.id,
                  toolCallId: applyState.toolCallId,
                  streamId: applyState.streamId,
                  filepath:
                    newApplyState?.filepath ?? applyState.filepath ?? "",
                  before: newApplyState?.originalFileContent,
                  after: newApplyState?.fileContent,
                  final: true,
                });

                // Accepted only now: a sibling tool call finishing meanwhile must not see this one
                // as done while its result (with the context update) is still being prepared.
                dispatch(
                  acceptToolCall({
                    toolCallId: applyState.toolCallId,
                  }),
                );

                // Add autoformatting diff to tool output if present
                if (applyState.autoFormattingDiff) {
                  dispatch(
                    updateToolCallOutput({
                      toolCallId: applyState.toolCallId,
                      contextItems: [
                        {
                          icon: "info",
                          name: "Auto-formatting Applied",
                          description: "Editor auto-formatting changes",
                          content: `Along with your edits, the editor applied the following auto-formatting:\n\n${applyState.autoFormattingDiff}\n\n(Note: Pay close attention to changes such as single quotes being converted to double quotes, semicolons being removed or added, long lines being broken into multiple lines, adjusting indentation style, adding/removing trailing commas, etc. This will help you ensure future SEARCH/REPLACE operations to this file are accurate.)`,
                          hidden: false,
                        },
                        ...partialNote,
                        ...(refreshNote ? [refreshNote] : []),
                      ],
                    }),
                  );
                } else {
                  const multi = takeMultiFileSummary(applyState.toolCallId);
                  dispatch(
                    updateToolCallOutput({
                      toolCallId: applyState.toolCallId,
                      contextItems: [
                        {
                          name: "Edit Success",
                          content: multi
                            ? `Applied:\n${multi.join("\n")}`
                            : `Successfully edited ${applyState.filepath}`,
                          description: "",
                          hidden: true,
                        },
                        ...partialNote,
                        ...(refreshNote ? [refreshNote] : []),
                      ],
                    }),
                  );
                }
              } else {
                discardRefresh(applyState.toolCallId, applyState.streamId);
                // keep the more precise reason recorded when the apply was refused
                if (
                  !toolCallState.output?.some((o) => o.name === "Apply Error")
                ) {
                  dispatch(
                    updateToolCallOutput({
                      toolCallId: applyState.toolCallId,
                      contextItems: [
                        {
                          name: "Edit Failed",
                          content: `Failed to edit ${applyState.filepath}. To continue working with the file, read it again to see the most up-to-date contents`,
                          description: "",
                          hidden: true,
                        },
                      ],
                    }),
                  );
                }
              }

              void dispatch(
                streamResponseAfterToolCall({
                  toolCallId: applyState.toolCallId,
                }),
              );
            }
          }
        }
      }
    }
  },
);

export const applyForEditTool = createAsyncThunk<
  void,
  ApplyToFilePayload & { toolCallId: string },
  ThunkApiType
>("apply/editTool", async (payload, { dispatch, getState, extra }) => {
  const { toolCallId, streamId } = payload;
  dispatch(
    updateApplyState({
      streamId,
      toolCallId,
      status: "not-started",
    }),
  );

  if (payload.filepath)
    await noteProposal(
      toolCallId,
      [
        {
          filepath: payload.filepath,
          text: payload.text,
          base: payload.isSearchAndReplace ? payload.base : undefined,
        },
      ],
      { isWhole: !!payload.isSearchAndReplace },
      { dispatch, getState, ideMessenger: extra.ideMessenger },
    );

  // what the editor reports for the file before the edit, to tell new problems from old ones
  await captureBaseline(extra.ideMessenger.ide, streamId, payload.filepath);

  let didError = false;
  let declined = false;
  let conflict: string | undefined;
  const session = getState()?.session;
  const question = watchQuestion(toolCallId, getState, extra.ideMessenger);
  try {
    const tool = session
      ? selectToolCallById(getState(), toolCallId)?.toolCall.function.name
      : undefined;
    const allowed =
      !!tool &&
      getState().ui?.toolSettings?.[tool] === "allowedWithoutPermission";
    const response = await extra.ideMessenger.request("applyToFile", {
      ...payload,
      ...(allowed ? { autoAccept: true } : {}),
      task: session
        ? taskRefOfToolCall(session.id, session.history, toolCallId)
        : undefined,
      tool,
    });
    if (response.status === "error") {
      didError = true;
      declined = !!response.error?.includes(APPLY_DECLINED);
      const at = response.error?.indexOf(APPLY_CONFLICT) ?? -1;
      if (at >= 0) {
        conflict = response.error!.slice(at + APPLY_CONFLICT.length).trim();
      }
    }
  } catch (e) {
    didError = true;
  } finally {
    question.over();
  }
  if (didError) {
    const state = getState();

    const toolCallState = selectToolCallById(state, toolCallId);
    const applyState = selectApplyStateByToolCallId(state, toolCallId);
    if (
      toolCallState &&
      applyState &&
      applyState.status !== "closed" &&
      toolCallState.status === "calling"
    ) {
      if (declined) {
        // the user said no: the same as rejecting a diff
        dispatch(cancelToolCall({ toolCallId }));
        void dispatch(
          handleApplyStateUpdate({
            status: "closed",
            streamId: applyState.streamId,
            toolCallId,
          }),
        );
        return;
      }
      dispatch(
        errorToolCall({
          toolCallId,
        }),
      );
      dispatch(
        updateToolCallOutput({
          toolCallId,
          contextItems: [
            {
              icon: "problems",
              name: "Apply Error",
              description: "Failed to apply changes",
              content: conflict
                ? `The edit was not applied: ${conflict}\n\nRead the current file and propose the edit again if it is still needed.`
                : `Error editing file: failed to apply changes to file.\n\nPlease try again with correct args or notify the user and request further instructions.`,
              hidden: false,
            },
          ],
        }),
      );
      void dispatch(
        handleApplyStateUpdate({
          status: "closed",
          streamId: applyState.streamId,
          toolCallId,
        }),
      );
    }
  }
});
