/**
 * What was done in a task, as raw material for a skill or a workflow: the kinds of steps in their
 * order, taken from the record of the task. No model is asked, no result and no source is in it.
 */
import { redactSecretText } from "../tools/memory/memoryStore";
import type { TaskLedger } from "../util/taskLedger";

const MAX_LINES = 40;
/** They say how the agent worked, not what the task needed. */
const NOT_A_STEP =
  /^(update_plan|save_task_state|get_task_state|ask_user|find_capabilities|draft_capability|change_capability|get_project_memory)$/;

export function procedureOf(t: TaskLedger | undefined): string | undefined {
  if (!t || t.ops.length + t.changes.length < 3) return undefined;
  const events = [
    ...t.ops
      .filter((o) => !NOT_A_STEP.test(o.tool))
      .map((o) => ({
        at: o.at,
        text: `${o.tool} ${o.target}${o.status === "failed" ? " (failed)" : ""}`,
      })),
    ...t.changes
      .filter((c) => c.state === "applied")
      .map((c) => ({ at: c.at, text: `changed ${c.files.join(", ")}` })),
  ].sort((a, b) => a.at - b.at);
  const lines: string[] = [];
  for (const e of events) if (lines.at(-1) !== e.text) lines.push(e.text);
  const verified = t.verifications.at(-1);
  const facts = t.findings
    .filter((f) => f.kind === "convention")
    .map((f) => f.text);
  return redactSecretText(
    [
      `The task: ${t.deliverable}`,
      `What was done, in order${lines.length > MAX_LINES ? ` (the last ${MAX_LINES})` : ""}:`,
      ...lines.slice(-MAX_LINES).map((l) => `- ${l.slice(0, 160)}`),
      ...(verified
        ? [
            `Verified by: ${verified.label}: ${verified.passed ? "passed" : "not passed"}`,
          ]
        : ["It was not verified by a test or check."]),
      ...(facts.length
        ? [`How things are done here: ${facts.join("; ")}`]
        : []),
      "",
      "Write the general procedure: which kind of file, not these files; leave out detours and what failed; say how to verify; name what is optional. Do not copy source code or details of this one task.",
    ].join("\n"),
  );
}
