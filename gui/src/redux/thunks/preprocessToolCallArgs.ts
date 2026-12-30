import { ToolCallState } from "core";
import { ContinueErrorReason } from "core/util/errors";

import { IIdeMessenger } from "../../context/IdeMessenger";
import {
  errorToolCall,
  setProcessedToolCallArgs,
  updateToolCallOutput,
} from "../slices/sessionSlice";
import { perf } from "core/util/perfTrace";
import { categoryOf, toolHealth } from "core/util/toolHealth";
import {
  afterRepeatedFailures,
  recordFailedEdit,
  repeatedFailedEditRefusal,
} from "../../util/failedEditGuard";
import { boundMessage, failedBeforeRun } from "../../util/taskExecution";
import { failureText, isAlreadyDone } from "../../util/toolFailure";
import { truncatedArgsMessage } from "../../util/truncatedToolCall";
import { selectActiveTools } from "../selectors/selectActiveTools";
import { AppThunkDispatch, RootState } from "../store";

export async function preprocessToolCalls(
  dispatch: AppThunkDispatch,
  ideMessenger: IIdeMessenger,
  generatedToolCalls: ToolCallState[],
  getState: () => RootState,
): Promise<void> {
  const { id: sessionId } = getState().session;
  // Tool call pre-processing
  await Promise.all(
    generatedToolCalls.map(async (tcState) => {
      const truncated = truncatedArgsMessage(tcState);
      if (truncated) {
        dispatch(errorToolCall({ toolCallId: tcState.toolCallId }));
        dispatch(
          updateToolCallOutput({
            toolCallId: tcState.toolCallId,
            contextItems: [
              {
                icon: "problems",
                name: "Tool call cut off",
                description: "Arguments incomplete",
                content: truncated,
                hidden: false,
              },
            ],
          }),
        );
        toolHealth.because(sessionId, tcState.toolCallId, "invalid-arguments");
        failedBeforeRun(sessionId, tcState, truncated.split(".")[0]);
        return;
      }
      const name = tcState.toolCall.function.name;
      // the same edit again, with nothing changed since it failed: say that, not the same error
      const again = await repeatedFailedEditRefusal(
        ideMessenger.ide,
        sessionId,
        getState().session.history,
        tcState.toolCallId,
        name,
        tcState.parsedArgs,
      );
      let errorReason: ContinueErrorReason | undefined = undefined;
      let errorMessage: string | undefined = undefined;
      let preprocessedArgs: Record<string, unknown> | undefined = undefined;
      const result = await ideMessenger.request("tools/preprocessArgs", {
        toolName: tcState.toolCall.function.name,
        args: tcState.parsedArgs,
        toolCallId: tcState.toolCallId,
      });
      if (result.status === "success") {
        preprocessedArgs = result.content.preprocessedArgs;
        errorMessage = result.content.errorMessage;
        errorReason = result.content.errorReason;
      } else {
        errorMessage = result.error;
        errorReason = ContinueErrorReason.Unknown;
      }
      if (errorReason) {
        toolHealth.because(
          sessionId,
          tcState.toolCallId,
          categoryOf(errorReason),
        );
        const message = errorMessage ?? "the arguments are not valid";
        perf.count(sessionId, "toolErrors");
        failedBeforeRun(sessionId, tcState, message);
        if (!isAlreadyDone(message))
          await recordFailedEdit(
            ideMessenger.ide,
            sessionId,
            tcState.toolCallId,
            name,
            tcState.parsedArgs,
          );
        const instead = isAlreadyDone(message)
          ? undefined
          : afterRepeatedFailures(
              sessionId,
              getState().session.history,
              name,
              tcState.parsedArgs,
              selectActiveTools(getState()).map((t) => t.function.name),
            );
        dispatch(
          errorToolCall({
            toolCallId: tcState.toolCallId,
          }),
        );
        dispatch(
          updateToolCallOutput({
            toolCallId: tcState.toolCallId,
            contextItems: [
              {
                icon: "problems",
                name: "Invalid Tool Call",
                description: "",
                content: failureText(
                  name,
                  [boundMessage(sessionId, message), again, instead]
                    .filter(Boolean)
                    .join("\n\n"),
                  categoryOf(errorReason),
                ),
                hidden: false,
              },
            ],
          }),
        );
      } else if (preprocessedArgs) {
        dispatch(
          setProcessedToolCallArgs({
            toolCallId: tcState.toolCallId,
            newArgs: preprocessedArgs,
          }),
        );
      }
    }),
  );
}
