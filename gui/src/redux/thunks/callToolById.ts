import { createAsyncThunk, unwrapResult } from "@reduxjs/toolkit";
import { ContextItem, McpUiState } from "core";
import { BuiltInToolNames, CLIENT_TOOLS_IMPLS } from "core/tools/builtIn";
import { CUSTOM_TOOL_GROUP } from "core/tools/custom/types";
import { ContinueError, ContinueErrorReason } from "core/util/errors";
import { perf, summarizeTrace } from "core/util/perfTrace";
import {
  NOT_REQUESTED_MESSAGE,
  userRequestedVerification,
} from "core/tools/verification/verify";
import { renderChatMessage } from "core/util/messageContent";
import {
  toolCallSignature,
  trailingIdentical,
} from "core/util/repetitionDetector";

import { normalizePathArg, scopeOf } from "core/util/evidence";
import { lastUserIndex } from "../../util/agentPlan";
import { peekRuntime, runtimeToolEvent } from "../../util/agentRuntime";
import {
  afterTool,
  beforeTool,
  boundMessage,
  changedTestFiles,
  ledgerIdOf,
} from "../../util/taskExecution";
import { taskRefOfToolCall } from "../../util/taskRef";
import { isSpec } from "core/util/taskLedger";
import { contextCovers, uncertainRepeatRefusal } from "core/util/runtimeState";
import { callClientTool } from "../../util/clientTools/callClientTool";
import {
  recordFailedEdit,
  repeatedFailedEditRefusal,
} from "../../util/failedEditGuard";
import {
  changedBefore,
  changesBefore,
  overlapRefusal,
  survivesEarlierEdit,
  runWithoutItsEdit,
  waitForEarlierCalls,
} from "../../util/editCoordinator";
import { adoptCurrentFile, staleFileRefusal } from "../../util/staleFileGuard";
import { planProblem, waysToAsk } from "../../util/planChecks";
import { selectActiveTools } from "../selectors/selectActiveTools";
import { selectSelectedChatModel } from "../slices/configSlice";
import {
  acceptToolCall,
  errorToolCall,
  setInactive,
  setToolCallCalling,
  updateToolCallOutput,
} from "../slices/sessionSlice";
import { RootState, ThunkApiType } from "../store";
import { findToolCallById, logToolUsage } from "../util";
import { streamResponseAfterToolCall } from "./streamResponseAfterToolCall";
import { isStreamWrapperActive } from "./streamThunkWrapper";

/**
 * Refuses the 3rd identical consecutive call of a tool whose results are not tracked by version.
 * For the others taskExecution decides, which knows whether anything changed in between.
 */
function identicalCallRefusal(
  history: RootState["session"]["history"],
  toolCallId: string,
  name: string,
  args: unknown,
): string | undefined {
  if (scopeOf(name, args)) return undefined;
  const prior: string[] = [];
  // since the user's last message: "run it again" is a reason to run it again
  for (const item of history.slice(lastUserIndex(history) + 1)) {
    for (const tc of item.toolCallStates ?? []) {
      if (tc.toolCallId === toolCallId) continue;
      // failures are counted by taskExecution, which knows temporary ones and what changed since
      if (tc.status === "errored") continue;
      prior.push(toolCallSignature(tc.toolCall.function.name, tc.parsedArgs));
    }
  }
  if (trailingIdentical(prior, toolCallSignature(name, args)) >= 2) {
    return `This exact ${name} call was already made twice with the same result. Do not repeat it: use different arguments or a different tool, or answer with what you have.`;
  }
  return undefined;
}

/**
 * Verification tools run only when the user's latest message asks for them, or, for tests, on test
 * files this task changed: those are part of what was asked for.
 */
function verificationRefusal(
  sessionId: string,
  history: RootState["session"]["history"],
  name: string,
  args: any,
  toolCallId: string,
): string | undefined {
  const kind =
    name === BuiltInToolNames.RunTests
      ? "tests"
      : name === BuiltInToolNames.RunChecks
        ? "checks"
        : name === BuiltInToolNames.FindTests
          ? "find-tests"
          : undefined;
  if (!kind || args?.logId) return undefined;
  const lastUser = [...history]
    .reverse()
    .find((h) => h.message.role === "user");
  const text = lastUser ? renderChatMessage(lastUser.message) : "";
  if (userRequestedVerification(text, kind)) return undefined;
  if (kind !== "tests") return NOT_REQUESTED_MESSAGE;
  const own = [
    ...new Set([
      ...changedTestFiles(sessionId),
      ...changedBefore(history, toolCallId).filter(isSpec),
    ]),
  ];
  if (own.length === 0) return NOT_REQUESTED_MESSAGE;
  const files = ([] as unknown[])
    .concat(args?.files ?? [])
    .map((f) => normalizePathArg(String(f)));
  const isOwn = (f: string) =>
    own.some((o) => o === f || o.endsWith(`/${f}`) || f.endsWith(`/${o}`));
  return files.length > 0 && files.every(isOwn)
    ? undefined
    : `Not run: the user has not asked to run the tests. You may run the test files you changed: run_tests files=${JSON.stringify(own.slice(0, 5))}.`;
}

export const callToolById = createAsyncThunk<
  void,
  { toolCallId: string; isAutoApproved?: boolean; depth?: number },
  ThunkApiType
>("chat/callTool", async (inputs, { dispatch, extra, getState }) => {
  const { toolCallId, isAutoApproved, depth = 0 } = inputs;

  const state = getState();
  const traceSession = state.session.id;
  const guardStart = performance.now();
  const toolCallState = findToolCallById(state.session.history, toolCallId);
  if (!toolCallState) {
    console.warn(`Tool call with ID ${toolCallId} not found`);
    return;
  }

  if (toolCallState.status !== "generated") {
    return;
  }

  const selectedChatModel = selectSelectedChatModel(state);

  if (!selectedChatModel) {
    throw new Error("No model selected");
  }

  dispatch(
    setToolCallCalling({
      toolCallId,
    }),
  );
  // Agent Runtime State: this operation is now running (and a task waiting for approval is not)
  runtimeToolEvent(state.session.id, getState().session.history);

  // a tool approved by hand starts the next segment of the request (see perfTrace)
  perf.ensure(traceSession);
  perf.count(traceSession, "toolCalls");
  let output: ContextItem[] | undefined = undefined;
  let mcpUiState: McpUiState | undefined = undefined;
  let error: ContinueError | undefined = undefined;
  let streamResponse: boolean;

  // IMPORTANT:
  // Errors that occur while calling tool call implementations
  // Are caught and passed in output as context items
  // Errors that occur outside specifically calling the tool
  // Should not be caught here - should be handled as normal stream errors
  // Edits of one step to the same file: refuse a conflicting one, run the others one after the
  // other, each against the file the previous one left (see editCoordinator).
  const toolName = toolCallState.toolCall.function.name;
  let waitedEarlier = false;
  const overlap = overlapRefusal(getState().session.history, toolCallId);
  if (!overlap) {
    const wait = await waitForEarlierCalls(
      () => getState().session.history,
      toolCallId,
    );
    if (wait === "stopped") return; // stopped or rejected while waiting: nothing to run
    waitedEarlier = wait === "waited";
    // the edits it waited for are on record before it runs, or a test would count as older than them
    if (waitedEarlier)
      runtimeToolEvent(state.session.id, getState().session.history);
  }

  const refusal =
    overlap ??
    runWithoutItsEdit(getState().session.history, toolCallId) ??
    (changesBefore(getState().session.history, toolCallId)
      ? planProblem(
          state.session.id,
          getState().session.history,
          toolCallState,
          waysToAsk(selectActiveTools(getState()), getState().ui.toolSettings),
        )
      : undefined) ??
    verificationRefusal(
      state.session.id,
      getState().session.history,
      toolCallState.toolCall.function.name,
      toolCallState.parsedArgs,
      toolCallId,
    ) ??
    identicalCallRefusal(
      state.session.history,
      toolCallId,
      toolCallState.toolCall.function.name,
      toolCallState.parsedArgs,
    ) ??
    (await repeatedFailedEditRefusal(
      extra.ideMessenger.ide,
      state.session.id,
      state.session.history,
      toolCallId,
      toolCallState.toolCall.function.name,
      toolCallState.parsedArgs,
    )) ??
    (await (async () => {
      if (waitedEarlier && survivesEarlierEdit(toolName)) {
        // anchored on exact text: still valid if the text is still there, which the edit checks
        await adoptCurrentFile(
          extra.ideMessenger.ide,
          state.session.id,
          toolCallState.parsedArgs,
        );
        return undefined;
      }
      const stale = await staleFileRefusal(
        extra.ideMessenger.ide,
        state.session.id,
        toolName,
        toolCallState.parsedArgs,
        toolCallId,
      );
      return stale && waitedEarlier
        ? `An earlier edit to this file in the same step was applied first, so line numbers and text moved. ${stale}`
        : stale;
    })()) ??
    (() => {
      const rt = peekRuntime(state.session.id);
      // context for this task was already prepared: do not discover the same things again
      if (
        rt &&
        toolCallState.toolCall.function.name ===
          BuiltInToolNames.PrepareContext &&
        contextCovers(
          rt,
          ([] as string[]).concat(toolCallState.parsedArgs?.files ?? []),
        )
      ) {
        return "Context for this task was already prepared: see the task context at the start of the request and the working set in AGENT STATE. Do not repeat the discovery; use file_outline or read_symbol on the files you will change, or pass new files you need.";
      }
      return rt
        ? uncertainRepeatRefusal(
            rt,
            toolCallId,
            toolCallState.toolCall.function.name,
            toolCallState.parsedArgs,
          )
        : undefined;
    })();
  // Known already, only partly known, or failing the same way every time: see taskExecution
  const ticket = refusal
    ? undefined
    : await beforeTool(
        extra.ideMessenger,
        state.session.id,
        getState().session.history,
        toolCallState,
      );
  const notRun =
    refusal ??
    (ticket?.decision.action === "refuse"
      ? ticket.decision.message
      : undefined);
  const execStart = performance.now();
  perf.stage(traceSession, "toolGuard", execStart - guardStart);
  perf.span(traceSession, "toolGuard", guardStart, execStart);
  try {
    if (notRun) {
      error = new ContinueError(ContinueErrorReason.Unspecified, notRun);
      streamResponse = true;
    } else if (ticket?.decision.action === "answer") {
      output = ticket.decision.output;
      streamResponse = true;
    } else if (
      CLIENT_TOOLS_IMPLS.find(
        (toolName) => toolName === toolCallState.toolCall.function.name,
      )
    ) {
      // Tool is called on client side
      const {
        output: clientToolOutput,
        respondImmediately,
        error: clientToolError,
      } = await callClientTool(toolCallState, {
        dispatch,
        ideMessenger: extra.ideMessenger,
        getState,
      });
      output = clientToolOutput;
      error = clientToolError;
      streamResponse = respondImmediately;
      perf.stage(traceSession, "apply", performance.now() - execStart);
    } else {
      // Tool is called on core side
      const narrowed =
        ticket?.decision.action === "run" ? ticket.decision.args : undefined;
      const result = await extra.ideMessenger.request("tools/call", {
        toolCall: narrowed
          ? {
              ...toolCallState.toolCall,
              function: {
                ...toolCallState.toolCall.function,
                arguments: JSON.stringify(narrowed),
              },
            }
          : toolCallState.toolCall,
        ledgerId: ledgerIdOf(state.session.id),
        // it may use built-in tools: only as far as the user allows them
        policies:
          toolCallState.tool?.group === CUSTOM_TOOL_GROUP
            ? state.ui.toolSettings
            : undefined,
        task: taskRefOfToolCall(
          state.session.id,
          state.session.history,
          toolCallId,
        ),
      });
      if (result.status === "error") {
        throw new Error(result.error);
      } else {
        if (typeof result.content.durationMs === "number") {
          perf.stage(traceSession, "toolCore", result.content.durationMs);
        }
        output = result.content.contextItems;
        mcpUiState = result.content.mcpUiState;
        error = result.content.errorMessage
          ? new ContinueError(
              result.content.errorReason || ContinueErrorReason.Unspecified,
              result.content.errorMessage,
            )
          : undefined;
      }
      streamResponse = true;
    }
  } catch (e) {
    ticket?.done(); // nobody may wait for a call that will not finish
    throw e;
  }
  // Stopped while it ran: what comes now is not a result any more, and nothing goes on from it
  if (
    findToolCallById(getState().session.history, toolCallId)?.status ===
    "canceled"
  ) {
    ticket?.done();
    return;
  }
  if (ticket && !notRun) {
    output = afterTool(
      state.session.id,
      getState().session.history,
      toolCallState,
      ticket,
      output,
      error?.message,
    );
  }

  if (!notRun && ticket?.decision.action !== "answer") {
    const execEnd = performance.now();
    const ms = execEnd - execStart;
    perf.stage(traceSession, "tool", ms);
    perf.span(traceSession, "tool", execStart, execEnd);
    perf.tool(traceSession, toolName, ms);
  }
  if (error) perf.count(traceSession, "toolErrors");

  if (error && !notRun) {
    // A failure of the edit itself (not one of our refusals): remember it, see failedEditGuard.
    await recordFailedEdit(
      extra.ideMessenger.ide,
      state.session.id,
      toolCallId,
      toolCallState.toolCall.function.name,
      toolCallState.parsedArgs,
    );
  }

  if (error) {
    dispatch(
      updateToolCallOutput({
        toolCallId,
        contextItems: [
          {
            icon: "problems",
            name: "Tool Call Error",
            description: "Tool Call Failed",
            content: `${toolCallState.toolCall.function.name} failed with the message: ${boundMessage(state.session.id, error.message)}\n\nPlease try something else or request further instructions.`,
            hidden: false,
          },
        ],
      }),
    );
  } else if (output?.length) {
    dispatch(
      updateToolCallOutput({
        toolCallId,
        contextItems: output,
        mcpUiState,
      }),
    );
  }

  if (streamResponse) {
    if (error) {
      logToolUsage(toolCallState, false, false, extra.ideMessenger, output);
      dispatch(
        errorToolCall({
          toolCallId,
        }),
      );
    } else {
      logToolUsage(toolCallState, true, true, extra.ideMessenger, output);
      dispatch(
        acceptToolCall({
          toolCallId,
        }),
      );
    }

    // Send to the LLM to continue the conversation
    const wrapped = await dispatch(
      streamResponseAfterToolCall({
        toolCallId,
        depth: depth + 1,
      }),
    );
    unwrapResult(wrapped);
  } else {
    // An edit handed to the editor, or a question for the user: nothing runs until they answer.
    // When no model step is running, this stretch of work is over; the next one starts when
    // they answer, so their decision time is not counted as the extension's.
    if (!isStreamWrapperActive()) {
      const done = perf.end(traceSession);
      if (done) console.info("[perf]", summarizeTrace(done).headline);
    }
    perf.markEdit(toolCallId);
    dispatch(setInactive());
  }
});
