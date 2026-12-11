import { createAsyncThunk } from "@reduxjs/toolkit";
import { runtimeStopped } from "../../util/agentRuntime";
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

    dispatch(setInactive());
    dispatch(abortStream());

    // Clear any dangling incomplete tool calls, thinking messages, etc.
    dispatch(clearDanglingMessages());
  },
);
