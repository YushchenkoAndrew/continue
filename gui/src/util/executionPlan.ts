import type { ChatHistoryItem, ToolCallState } from "core";
import { type ExecutionPlan, maskSecrets } from "core/tools/approval/plan";
import { latestPlanFromHistory, parseChecklist } from "core/tools/memory/plan";
import { renderChatMessage } from "core/util/messageContent";
import { needOf } from "core/util/taskLedger";

/** What an approval of this call would run, as core described it when it checked the call. */
export function planOf(
  call: Pick<ToolCallState, "processedArgs">,
): ExecutionPlan | undefined {
  return call.processedArgs?.plan as ExecutionPlan | undefined;
}

/** What an approval of this call sends back: the plan the user saw, by id and by content. */
export const approvalOf = (plan: ExecutionPlan) => ({
  planId: plan.id,
  fingerprint: plan.fingerprint,
});

/** At most the end of what the agent said: the last words before a call are about the call. */
const MAX_REASON = 240;

export interface Reason {
  text: string;
  /** Where it is from: the call, what the agent said before it, its plan, or nobody said it. */
  from: "call" | "words" | "plan" | "none";
}

/** What is asked for: a kind of plan, a change of files, or a tool nothing is known about. */
type Asked = ExecutionPlan["kind"] | "edit" | "other";

const VERIFY = "Requested by the agent to verify the current changes.";
const NO_REASON: Partial<Record<Asked, string>> = {
  tests: VERIFY,
  checks: VERIFY,
  log: "Requested by the agent to look at the output again.",
};

const clip = (text: string) =>
  text.length > MAX_REASON ? `${text.slice(0, MAX_REASON - 1)}…` : text;

/** What a step of the plan has to be about to be the reason for this. */
const STEP_FOR: Partial<Record<Asked, ReturnType<typeof needOf>>> = {
  tests: "run",
  checks: "run",
  edit: "edit",
};

/** Why the agent wants this, from what it has said already. No model is asked. */
export function reasonFor(
  history: ChatHistoryItem[],
  call: Pick<ToolCallState, "toolCallId" | "purpose">,
  kind: Asked,
): Reason {
  const { toolCallId, purpose } = call;
  if (purpose)
    return {
      text: clip(maskSecrets(purpose.replace(/\s+/g, " ")).text),
      from: "call",
    };
  const at = history.findLastIndex((h) =>
    h.toolCallStates?.some((s) => s.toolCallId === toolCallId),
  );
  if (at !== -1) {
    const said = renderChatMessage(history[at].message)
      .replace(/```[\s\S]*?(```|$)/g, " ")
      .trim();
    const last = said
      .split(/\n\s*\n/)
      .map((p) => p.replace(/\s+/g, " ").trim())
      .filter((p) => /[\p{L}]/u.test(p))
      .pop();
    if (last) {
      return { text: clip(maskSecrets(last).text), from: "words" };
    }
    // not from an earlier request: its plan is about something else
    const asked = history.findLastIndex((h) => h.message.role === "user");
    const plan = latestPlanFromHistory(history.slice(asked + 1, at + 1));
    const underWay =
      (plan &&
        parseChecklist(plan)?.steps.filter(
          (s) => s.status === "in_progress",
        )) ||
      [];
    // of several, one that nothing has shown yet can be left over from before
    const step =
      underWay.find(
        (s) => STEP_FOR[kind] && needOf(s.text) === STEP_FOR[kind],
      ) ?? underWay.at(-1);
    if (step) return { text: maskSecrets(step.text).text, from: "plan" };
  }
  return {
    text: NO_REASON[kind] ?? "The agent gave no reason.",
    from: "none",
  };
}
