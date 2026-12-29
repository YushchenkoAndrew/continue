import { createAsyncThunk } from "@reduxjs/toolkit";
import { perf } from "core/util/perfTrace";
import { runtimeStopped } from "../../util/agentRuntime";
import { endCustomTools } from "../../util/customTools";
import {
  abortStream,
  clearDanglingMessages,
  setInactive,
} from "../slices/sessionSlice";
import { ThunkApiType } from "../store";

export const cancelStream = createAsyncThunk<void, undefined, ThunkApiType>(
  "chat/cancelStream",
  async (messages, { dispatch, extra, getState }) => {
    // Agent Runtime State: whatever was running is now interrupted (a stream error has already
    // marked the task failed). Taken before the dangling calls are cleared.
    runtimeStopped(getState().session.id, getState().session.history, false);
    // counted on the open trace only (a retry's own cancel counts too: it is a cancelled attempt)
    perf.count(getState().session.id, "cancellations");

    endCustomTools(extra.ideMessenger, getState().session.history);
    dispatch(setInactive());
    dispatch(abortStream());

    // Clear any dangling incomplete tool calls, thinking messages, etc.
    dispatch(clearDanglingMessages());
  },
);
