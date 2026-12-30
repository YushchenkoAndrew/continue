import type { ToolCallState } from "core";
import { BuiltInToolNames } from "core/tools/builtIn";
import { useCallback } from "react";
import { useAppSelector } from "../../../redux/hooks";
import { planOf } from "../../../util/executionPlan";
import { editNotes } from "../../../util/proposedEdits";
import { isEditTool } from "../../../util/toolCallState";
import type { Waiting } from "./ApprovalCard";

/** Their own content is the question, or there is none. */
const NO_CARD = new Set<string>([
  BuiltInToolNames.AskUser,
  BuiltInToolNames.UpdatePlan,
]);

/** What a call waits for the user with, if it does. */
export function useWaitingFor(): (call: ToolCallState) => Waiting | undefined {
  const applyStates = useAppSelector(
    (s) => s.session.codeBlockApplyStates.states,
  );
  const settings = useAppSelector((s) => s.ui.toolSettings);
  const isStreaming = useAppSelector((s) => s.session.isStreaming);

  return useCallback(
    (call) => {
      const name = call.toolCall.function?.name ?? "";
      const auto =
        (settings[name] ?? call.tool?.defaultToolPolicy) ===
        "allowedWithoutPermission";
      if (call.status === "calling" && isEditTool(name)) {
        if (editNotes(call).awaiting) return { for: "edit" };
        const review = applyStates.findLast(
          (a) => a.toolCallId === call.toolCallId,
        );
        // an edit that is allowed is accepted as soon as it is there
        return review?.status === "done" && !auto
          ? { for: "edit", review }
          : undefined;
      }
      if (call.status !== "generated" || isEditTool(name) || NO_CARD.has(name))
        return undefined;
      // about to run by itself, unless the turn stopped here: then it does wait
      if (auto && isStreaming) return undefined;
      const plan = planOf(call);
      return plan ? { for: "plan", plan } : { for: "other" };
    },
    [applyStates, settings, isStreaming],
  );
}
