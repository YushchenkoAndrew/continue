import type { Middleware } from "@reduxjs/toolkit";
import type { ToolCallState } from "core";
import { toolHealth } from "core/util/toolHealth";
import {
  acceptToolCall,
  cancelOpenToolCalls,
  cancelToolCall,
  errorToolCall,
  setToolCallCalling,
} from "../redux/slices/sessionSlice";
import type { RootState } from "../redux/store";
import { isEditTool } from "./toolCallState";

/** Actions that can end or start a call: nothing else is looked at, streaming least of all. */
const WATCHED = new Set<string>([
  acceptToolCall.type,
  cancelOpenToolCalls.type,
  cancelToolCall.type,
  errorToolCall.type,
  setToolCallCalling.type,
]);

const callsOf = (s: RootState): ToolCallState[] => {
  const out: ToolCallState[] = [];
  // the calls an action is about are in one of the last answers
  for (const h of s.session.history.slice(-40))
    if (h.toolCallStates) out.push(...h.toolCallStates);
  return out;
};

/** Writes down what becomes of every tool call, from the only place that decides it: its state. */
export const toolHealthMiddleware: Middleware =
  (api) => (next) => (action: any) => {
    if (!WATCHED.has(action?.type)) return next(action);
    const before = new Map(
      callsOf(api.getState() as RootState).map((c) => [c.toolCallId, c.status]),
    );
    const result = next(action);
    const state = api.getState() as RootState;
    const { id } = state.session;
    for (const c of callsOf(state)) {
      if (before.get(c.toolCallId) === c.status) continue;
      const { name } = c.toolCall.function;
      if (c.status === "calling") toolHealth.started(id, c.toolCallId);
      else if (c.status === "done") toolHealth.ended(id, c.toolCallId, "done");
      else if (c.status === "errored")
        toolHealth.ended(id, c.toolCallId, "failed");
      else if (c.status === "canceled")
        toolHealth.ended(
          id,
          c.toolCallId,
          "cancelled",
          action.type === cancelToolCall.type,
          isEditTool(name),
        );
    }
    return result;
  };
