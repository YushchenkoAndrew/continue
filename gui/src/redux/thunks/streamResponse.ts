import { createAsyncThunk, unwrapResult } from "@reduxjs/toolkit";
import { JSONContent } from "@tiptap/core";
import { InputModifiers } from "core";

import { v4 as uuidv4 } from "uuid";
import { resolveEditorContent } from "../../components/mainInput/TipTapEditor/utils/resolveEditorContent";
import { BuiltInToolNames } from "core/tools/builtIn";
import { perf } from "core/util/perfTrace";
import { renderChatMessage } from "core/util/messageContent";
import {
  prepareTaskContext,
  shouldPrepareContext,
} from "../../util/taskContext";
import { selectActiveTools } from "../selectors/selectActiveTools";
import { selectSelectedChatModel } from "../slices/configSlice";
import {
  resetNextCodeBlockToApplyIndex,
  setActive,
  setIsGatheringContext,
  submitEditorAndInitAtIndex,
  updateHistoryItemAtIndex,
} from "../slices/sessionSlice";
import { ThunkApiType } from "../store";
import { councilSnapshot } from "../slices/councilSlice";
import { runCouncilThunk } from "./council";
import { streamNormalInput } from "./streamNormalInput";
import { streamThunkWrapper } from "./streamThunkWrapper";
import { updateFileSymbolsFromFiles } from "./updateFileSymbols";

export const streamResponseThunk = createAsyncThunk<
  void,
  {
    editorState: JSONContent;
    modifiers: InputModifiers;
    index?: number;
  },
  ThunkApiType
>(
  "chat/streamResponse",
  async ({ editorState, modifiers, index }, { dispatch, extra, getState }) => {
    // one trace per user request, with its own request id (timings and counters only)
    const traceSession = getState().session.id;
    perf.begin(traceSession);
    const preprocessStart = performance.now();
    await dispatch(
      streamThunkWrapper(async () => {
        const state = getState();
        const selectedChatModel = selectSelectedChatModel(state);
        const inputIndex = index ?? state.session.history.length; // Either given index or concat to end

        if (!selectedChatModel) {
          throw new Error("No chat model selected");
        }
        dispatch(
          submitEditorAndInitAtIndex({ index: inputIndex, editorState }),
        );

        dispatch(resetNextCodeBlockToApplyIndex());

        const defaultContextProviders =
          state.config.config.experimental?.defaultContext ?? [];

        // Resolve context providers and construct new history
        const {
          selectedContextItems,
          selectedCode,
          content,
          legacyCommandWithInput,
        } = await resolveEditorContent({
          editorState,
          modifiers,
          ideMessenger: extra.ideMessenger,
          defaultContextProviders,
          availableSlashCommands: state.config.config.slashCommands,
          dispatch,
          getState,
        });

        // symbols for both context items AND selected codeblocks
        const filesForSymbols = [
          ...selectedContextItems
            .filter((item) => item.uri?.type === "file" && item?.uri?.value)
            .map((item) => item.uri!.value),
          ...selectedCode.map((rif) => rif.filepath),
        ];
        void dispatch(updateFileSymbolsFromFiles(filesForSymbols));

        // Smarter context preparation: find the files, roles and dependencies the task is about
        // before the model starts, deterministically and without a chat-model call.
        const taskText = renderChatMessage({ role: "user", content });
        if (
          !legacyCommandWithInput &&
          shouldPrepareContext({
            text: taskText,
            mode: getState().session.mode,
            toolAvailable: selectActiveTools(getState()).some(
              (t) => t.function.name === BuiltInToolNames.PrepareContext,
            ),
          })
        ) {
          dispatch(setIsGatheringContext(true));
          try {
            const prepared = await prepareTaskContext(
              extra.ideMessenger,
              taskText,
            );
            if (prepared) selectedContextItems.push(prepared);
          } finally {
            dispatch(setIsGatheringContext(false));
          }
        }

        const messageId = uuidv4();
        dispatch(
          updateHistoryItemAtIndex({
            index: inputIndex,
            updates: {
              message: {
                role: "user",
                content,
                id: messageId,
              },
              contextItems: selectedContextItems,
            },
          }),
        );

        // (the optional council below makes its own model calls and is not preprocessing)
        perf.stage(
          traceSession,
          "preprocess",
          performance.now() - preprocessStart,
        );

        // Opt-in council: analyse the task with several agents first. It only
        // produces a plan; implementation still goes through the normal agent.
        if (
          getState().session.mode === "agent" &&
          getState().council.enabled &&
          !legacyCommandWithInput
        ) {
          const task = renderChatMessage({ role: "user", content }).trim();
          if (task) {
            dispatch(setActive()); // shows the stop button while the council works
            try {
              const council = unwrapResult(
                await dispatch(
                  runCouncilThunk({
                    task,
                    turnKey: messageId,
                    extraContext: selectedContextItems
                      .map((c) => `## ${c.name}\n${c.content.slice(0, 3000)}`)
                      .join("\n\n"),
                  }),
                ),
              );
              // the user pressed stop: do not start the agent
              if (council.outcome === "cancelled") return;
            } catch (e) {
              console.error("Council failed, continuing without it", e);
            } finally {
              // keep the run with its message: it survives reloads and later runs
              const saved = councilSnapshot(getState().council.run);
              if (saved?.turnKey === messageId) {
                dispatch(
                  updateHistoryItemAtIndex({
                    index: inputIndex,
                    updates: { council: saved },
                  }),
                );
              }
            }
          }
        }

        unwrapResult(
          await dispatch(
            streamNormalInput({
              legacySlashCommandData: legacyCommandWithInput
                ? {
                    command: legacyCommandWithInput.command,
                    contextItems: selectedContextItems,
                    historyIndex: inputIndex,
                    input: legacyCommandWithInput.input,
                    selectedCode,
                  }
                : undefined,
            }),
          ),
        );
      }),
    );
  },
);
