/**
 * The steps of a workflow as calls in the chat. What a run has done is read from the conversation
 * (core/capabilities/workflowRun.ts decides what comes next), and its calls go the way of every
 * other call: checked, asked about, ordered, stopped, counted. So there is no second place where
 * something is run, and a run that was stopped, or a window that was closed, loses nothing.
 */
import type { ChatHistoryItem, ToolCallDelta, ToolCallState } from "core";
import type { WorkflowRun } from "core/capabilities/types";
import {
  nextOf,
  renderRun,
  type Next,
  type RunEvent,
  stepOfCall,
} from "core/capabilities/workflowRun";
import { BuiltInToolNames } from "core/tools/builtIn";
import { renderContextItems } from "core/util/messageContent";

interface Active {
  run: WorkflowRun;
  events: RunEvent[];
  /** The user has said something since: it goes on when it is resumed, not by itself. */
  paused: boolean;
}

const argsOf = (c: ToolCallState) =>
  (c.parsedArgs ?? {}) as Record<string, any>;

/** What the tool returned, without what the extension adds for the model. */
function resultOf(c: ToolCallState): string {
  return renderContextItems(
    (c.output ?? []).filter((i) => i.name !== "Context update"),
  )
    .replace(/\n+\[E\d+\]\s*$/, "")
    .trim();
}

/** The workflow that was started last, with all that has happened in it. */
export function activeWorkflow(history: ChatHistoryItem[]): Active | undefined {
  let active: Active | undefined;
  for (const h of history) {
    if (h.message.role === "user" && active) active.paused = true;
    for (const c of h.toolCallStates ?? []) {
      if (c.toolCall.function.name === BuiltInToolNames.RunWorkflow) {
        if (c.status !== "done") continue;
        const run = c.output?.find((i) => i.workflow)?.workflow;
        const args = argsOf(c);
        if (run) active = { run, events: [], paused: false };
        else if (active && args.resume) {
          active.events.push({ type: "resume" });
          active.paused = false;
        } else if (active && args.step) {
          active.events.push({
            type: "report",
            step: String(args.step),
            ok: args.ok !== false,
            text: String(args.result ?? ""),
          });
          active.paused = false;
        }
        continue;
      }
      const of = stepOfCall(c.toolCallId);
      if (!active || of?.run !== active.run.id) continue;
      active.events.push({
        type: "call",
        step: of.step,
        status:
          c.status === "done"
            ? "done"
            : c.status === "errored"
              ? "failed"
              : c.status === "canceled"
                ? "stopped"
                : "running",
        text: resultOf(c),
        tests: c.output?.find((i) => i.testResult)?.testResult?.status,
      });
    }
  }
  return active;
}

const nextIn = (a: Active): Next => nextOf(a.run, a.events);

export interface StepCall {
  call: ToolCallDelta & { id: string };
  /** Why it cannot be made, said in place of its result. */
  problem?: string;
}

/** The calls that come next without asking the model; nothing if it is the model's turn. */
export function nextWorkflowCalls(
  history: ChatHistoryItem[],
): StepCall[] | undefined {
  const a = activeWorkflow(history);
  if (!a || a.paused) return undefined;
  const next = nextIn(a);
  if (next.do !== "calls") return undefined;
  return next.calls.map((c) => ({
    call: {
      id: c.id,
      type: "function" as const,
      function: { name: c.tool, arguments: JSON.stringify(c.args) },
    },
    problem: c.problem,
  }));
}

/** For the end of the request: which step is the model's, or how it all ended. */
export function workflowNote(history: ChatHistoryItem[]): string {
  const a = activeWorkflow(history);
  if (!a) return "";
  const { workflow: w } = a.run;
  const next = nextIn(a);
  const steps = renderRun(a.run, a.events);
  const head = `\n\nWORKFLOW ${w.name} ${w.version}`;
  if (a.paused) {
    if (next.do === "finished") return "";
    if (next.do === "wait")
      return `${head} is not finished:\n${steps}\nA step is still running; do not start it again.`;
    return `${head} is not finished:\n${steps}\nIt waits. If the user wants it to go on, call run_workflow with resume=true${next.do === "model" ? `, or do the step "${next.step.id}" and report it` : ""}; otherwise leave it.`;
  }
  switch (next.do) {
    case "model":
      return `${head}\n${steps}\nThe step "${next.step.id}" is yours: ${next.text}\nDo only this. When it is done, call run_workflow with step="${next.step.id}", ok=true or false, and result= what came of it. The other steps run by themselves.`;
    case "finished":
      return `${head} has ended${next.ok ? "" : ", not all of it worked"}:\n${steps}\nTell the user how it ended. Say plainly which steps failed, were blocked or left out.`;
    case "stopped":
      return `${head} was stopped by the user:\n${steps}\nDo not go on with it unless the user asks; then call run_workflow with resume=true.`;
    case "wait":
      return `${head}\n${steps}\nA step is still running. Do not start it again. The steps after it need run_workflow with resume=true once it has ended: tell the user.`;
    default:
      return "";
  }
}
