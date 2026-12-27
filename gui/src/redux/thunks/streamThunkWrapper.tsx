import { createAsyncThunk } from "@reduxjs/toolkit";

import { perf, summarizeTrace } from "core/util/perfTrace";
import StreamErrorDialog from "../../pages/gui/StreamError";
import { runtimeStopped } from "../../util/agentRuntime";
import { analyzeError } from "../../util/errorAnalysis";

const OVERLOADED_RETRIES = 3;
const OVERLOADED_DELAY_MS = 2000;

function isOverloadedErrorMessage(message?: string): boolean {
  if (!message) return false;
  const lower = message.toLowerCase();
  return lower.includes("overloaded") || lower.includes("529");
}
import { selectSelectedChatModel } from "../slices/configSlice";
import { setDialogMessage, setShowDialog } from "../slices/uiSlice";
import { RootState, ThunkApiType } from "../store";
import { cancelStream } from "./cancelStream";
import { saveCurrentSession } from "./session";

/**
 * Wrappers nest: every model step that follows a tool call runs inside its own wrapper, so a
 * turn with N steps used to unwind through N wrappers and save the whole conversation N times
 * in a row, once the work was already done. Only the wrapper that finishes last saves.
 */
let activeWrappers = 0;

/** True while a model step (or the work around one) is running. */
export function isStreamWrapperActive(): boolean {
  return activeWrappers > 0;
}

export const streamThunkWrapper = createAsyncThunk<
  void,
  () => Promise<void>,
  ThunkApiType
>("chat/streamWrapper", async (runStream, { dispatch, getState }) => {
  const sessionId = getState().session.id;
  perf.ensure(sessionId);
  activeWrappers++;
  try {
    await runWithRetries(runStream, dispatch, getState);
  } finally {
    activeWrappers--;
  }
});

async function runWithRetries(
  runStream: () => Promise<void>,
  dispatch: (a: any) => any,
  getState: () => RootState,
): Promise<void> {
  for (let attempt = 0; attempt <= OVERLOADED_RETRIES; attempt++) {
    try {
      await runStream();
      const state = getState();
      if (!state.session.isInEdit && activeWrappers <= 1) {
        const sessionId = state.session.id;
        await perf.time(sessionId, "persist", () =>
          dispatch(
            saveCurrentSession({
              openNewSession: false,
              generateTitle: true,
            }),
          ),
        );
        const trace = perf.end(sessionId);
        if (trace) console.info("[perf]", summarizeTrace(trace).headline);
      }
      return;
    } catch (e) {
      // Get the selected model from the state for error analysis
      const state = getState();
      const selectedModel = selectSelectedChatModel(state);
      const { message } = analyzeError(e, selectedModel);

      const shouldRetry =
        isOverloadedErrorMessage(message) && attempt < OVERLOADED_RETRIES;

      if (shouldRetry) {
        await dispatch(cancelStream());
        const delayMs = OVERLOADED_DELAY_MS * 2 ** attempt;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        await dispatch(cancelStream());
      } else {
        // the error ended the task (a failed operation alone never does); cancelStream below
        // then closes whatever was still running
        runtimeStopped(getState().session.id, getState().session.history, true);
        await dispatch(cancelStream());
        dispatch(setDialogMessage(<StreamErrorDialog error={e} />));
        dispatch(setShowDialog(true));
        // the request ended with an error: close its trace so the next request starts clean
        if (activeWrappers <= 1) {
          const failed = perf.end(getState().session.id);
          if (failed) console.info("[perf]", summarizeTrace(failed).headline);
        }

        return;
      }
    }
  }
}
