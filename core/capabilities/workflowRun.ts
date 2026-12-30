/**
 * How far a run of a workflow is and what comes next, from what happened in the conversation. There
 * is no state besides the calls themselves: a run goes on after Stop or a restart from what is
 * there. The steps are ordinary tool calls, made by the chat in the way of the model's own, so they
 * have the same checks, approvals, order and Stop (see gui/src/util/workflowSteps.ts).
 *
 * Pure, without Node: the chat uses it.
 */
import { quoteArg } from "../tools/approval/plan";
import type { WorkflowRun, WorkflowStep } from "./types";

/** Something that happened in a run, in its order. */
export type RunEvent =
  | {
      type: "call";
      step: string;
      status: "running" | "done" | "failed" | "stopped";
      text: string;
      tests?: string;
    }
  /** The model says how its own step ended. */
  | { type: "report"; step: string; ok: boolean; text: string }
  /** Go on after a stop or a failure: what did not work is tried again. */
  | { type: "resume" };

export type StepState =
  | "open"
  | "running"
  | "done"
  | "failed"
  /** Stopped or rejected by the user. */
  | "stopped"
  /** Its condition was not met. */
  | "left out"
  /** Something it needs did not work. */
  | "blocked";

export interface StepResult {
  state: StepState;
  text: string;
  /** Why it failed or was left out. */
  why?: string;
  tries: number;
}

export interface NextCall {
  id: string;
  step: string;
  tool: string;
  args: Record<string, unknown>;
  /** It cannot be made: a value it needs is not there. */
  problem?: string;
}

export type Next =
  | { do: "wait" }
  | { do: "calls"; calls: NextCall[] }
  | { do: "model"; step: WorkflowStep; text: string }
  | { do: "stopped" }
  | { do: "finished"; ok: boolean };

const MAX_TRIES = 3;
const MAX_TOGETHER = 6;
const MAX_BOUND = 4000;
const PREFIX = "wf_";

export const callIdOf = (run: string, step: string, n: number) =>
  `${PREFIX}${run}_${step}_${n}`;
export function stepOfCall(
  id: string,
): { run: string; step: string } | undefined {
  const m = /^wf_([a-z0-9]+)_([a-z][a-z0-9-]*)_\d+$/.exec(id);
  return m ? { run: m[1], step: m[2] } : undefined;
}
/** A call that a workflow has made: it was asked for by whoever started the workflow. */
export const isWorkflowCall = (id: string) => !!stepOfCall(id);

const over = (r: StepResult | undefined) =>
  !!r && r.state !== "open" && r.state !== "running" && r.state !== "stopped";

function judged(
  step: WorkflowStep,
  e: Extract<RunEvent, { type: "call" }>,
): Pick<StepResult, "state" | "why"> {
  if (e.status === "running") return { state: "running" };
  if (e.status === "stopped") return { state: "stopped" };
  if (e.status === "failed") return { state: "failed", why: line(e.text) };
  if (step.ask)
    return /(^|\W)Continue\W*$/.test(e.text.trim())
      ? { state: "done" }
      : { state: "failed", why: "the user said no" };
  // a run of tests that did not pass has not worked, also if the definition does not say so
  if ((step.expect?.tests || step.tool === "run_tests") && e.tests !== "passed")
    return {
      state: "failed",
      why:
        !e.tests || e.tests === "unknown"
          ? "the result does not say how the tests ended"
          : `the tests: ${e.tests.replace("_", " ")}`,
    };
  const missing = step.expect?.contains?.find((c) => !e.text.includes(c));
  return missing === undefined
    ? { state: "done" }
    : { state: "failed", why: `the result does not contain "${missing}"` };
}

/** Each step with what became of it. */
export function progress(
  run: WorkflowRun,
  events: RunEvent[],
): Map<string, StepResult> {
  const steps = new Map(run.workflow.steps.map((s) => [s.id, s]));
  const out = new Map<string, StepResult>();
  for (const s of run.workflow.steps)
    out.set(s.id, { state: "open", text: "", tries: 0 });
  for (const e of events) {
    if (e.type === "resume") {
      for (const r of out.values())
        if (
          r.state === "stopped" ||
          (r.state === "failed" && r.tries < MAX_TRIES)
        ) {
          r.state = "open";
          r.why = undefined;
        }
      continue;
    }
    const step = steps.get(e.step);
    const r = out.get(e.step);
    if (!step || !r) continue;
    r.text = e.text;
    r.tries++;
    if (e.type === "report") {
      r.state = e.ok ? "done" : "failed";
      r.why = e.ok ? undefined : line(e.text);
    } else Object.assign(r, { why: undefined }, judged(step, e));
  }
  // what follows from that for the steps that have not begun
  for (let changed = true; changed;) {
    changed = false;
    for (const s of run.workflow.steps) {
      const r = out.get(s.id)!;
      if (r.state !== "open") continue;
      const needs = s.needs.map((n) => [n, out.get(n)] as const);
      const failed = needs.find(
        ([n, x]) =>
          // what never ran has no outcome a condition could be about
          x?.state === "blocked" ||
          (x?.state === "failed" &&
            !steps.get(n)?.optional &&
            s.when?.step !== n),
      );
      if (failed) {
        r.state = "blocked";
        r.why = `needs ${failed[0]}`;
        changed = true;
        continue;
      }
      if (!s.when || !needs.every(([, x]) => over(x))) continue;
      const x = out.get(s.when.step);
      if (!over(x)) continue;
      const met =
        (s.when.is === undefined ||
          x!.state === (s.when.is === "ok" ? "done" : "failed")) &&
        (s.when.contains === undefined || x!.text.includes(s.when.contains));
      if (!met) {
        r.state = "left out";
        r.why = `only if ${s.when.step} ${s.when.is ? `is ${s.when.is}` : `contains "${s.when.contains}"`}`;
        changed = true;
      }
    }
  }
  return out;
}

export function nextOf(run: WorkflowRun, events: RunEvent[]): Next {
  const state = progress(run, events);
  const all = [...state.values()];
  if (all.some((r) => r.state === "running")) return { do: "wait" };
  if (all.some((r) => r.state === "stopped")) return { do: "stopped" };
  const ready = run.workflow.steps.filter(
    (s) =>
      state.get(s.id)!.state === "open" &&
      s.needs.every((n) => over(state.get(n))),
  );
  if (ready.length === 0)
    return {
      do: "finished",
      ok: run.workflow.steps.every((s) => {
        const r = state.get(s.id)!;
        return (
          r.state === "done" ||
          r.state === "left out" ||
          (r.state === "failed" && !!s.optional)
        );
      }),
    };
  const toolCall = (s: WorkflowStep, id: string): NextCall => {
    const { value, missing } = bind(s.args ?? {}, run, state, s.tool);
    return {
      id,
      step: s.id,
      tool: s.tool!,
      args: value as Record<string, unknown>,
      ...(missing.length > 0 && {
        problem: `There is no value for {{${missing.join("}}, {{")}}}: the result it is taken from does not have it.`,
      }),
    };
  };
  // what only looks runs next to each other; everything else alone and in the order it is written
  const together = ready.filter((s) => s.tool && run.readOnly.includes(s.tool));
  const first = ready[0];
  const now =
    first.tool && run.readOnly.includes(first.tool)
      ? together.slice(0, MAX_TOGETHER)
      : [first];
  if (first.do !== undefined)
    return {
      do: "model",
      step: first,
      text: String(bind(first.do, run, state).value ?? first.do),
    };
  return {
    do: "calls",
    calls: now.map((s) => {
      const n = state.get(s.id)!.tries + 1;
      const id = callIdOf(run.id, s.id, n);
      return s.ask !== undefined
        ? {
            id,
            step: s.id,
            tool: "ask_user",
            args: {
              questions: [
                {
                  question: String(bind(s.ask, run, state).value),
                  options: ["Continue", "Stop"],
                  allowCustom: false,
                },
              ],
            },
          }
        : toolCall(s, id);
    }),
  };
}

// ------------------------------------------------------------------ values

const REFERENCE = /\{\{\s*([\w.-]+)\s*\}\}/g;

/** What the text of a workflow refers to: `inputs.file`, `steps.find.files.0`. */
export function references(value: unknown): string[] {
  if (typeof value === "string")
    return [...value.matchAll(REFERENCE)].map((m) => m[1]);
  if (Array.isArray(value)) return value.flatMap(references);
  if (value && typeof value === "object")
    return Object.values(value).flatMap(references);
  return [];
}

function lookUp(
  path: string,
  run: WorkflowRun,
  state: Map<string, StepResult>,
): unknown {
  const [where, name, ...rest] = path.split(".");
  if (where === "inputs") return run.inputs[name] ?? "";
  const text = state.get(name)?.text ?? "";
  if (rest.length === 0) return text.slice(0, MAX_BOUND);
  let at: any;
  try {
    // the result of a tool that returns JSON, without the notes behind it
    at = JSON.parse(/^\s*(?:\{[\s\S]*\}|\[[\s\S]*\])/.exec(text)?.[0] ?? "");
  } catch {
    return undefined;
  }
  for (const key of rest) at = at?.[key];
  return at;
}

/** Puts values in place of `{{…}}`. A value alone keeps its type; in a command it is quoted. */
export function bind(
  value: unknown,
  run: WorkflowRun,
  state: Map<string, StepResult>,
  tool?: string,
): { value: unknown; missing: string[] } {
  const missing: string[] = [];
  const get = (path: string) => {
    const v = lookUp(path, run, state);
    if (v === undefined || v === null) missing.push(path);
    return v ?? "";
  };
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === "string") {
      const alone = /^\{\{\s*([\w.-]+)\s*\}\}$/.exec(v);
      if (alone && !(tool === "run_terminal_command" && key === "command"))
        return get(alone[1]);
      return v.replace(REFERENCE, (_, path: string) => {
        const x = get(path);
        const s = typeof x === "string" ? x : JSON.stringify(x);
        return tool === "run_terminal_command" && key === "command"
          ? quoteArg(s)
          : s;
      });
    }
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (v && typeof v === "object")
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => [k, walk(x, k)]),
      );
    return v;
  };
  return { value: walk(value), missing };
}

// ------------------------------------------------------------------ in words

const line = (s: string) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > 160 ? `${t.slice(0, 159)}…` : t;
};

export function describeStep(s: WorkflowStep): string {
  const what =
    s.do !== undefined
      ? `the agent: ${line(s.do)}`
      : s.ask !== undefined
        ? `asks you: ${line(s.ask)}`
        : `${s.tool} ${line(JSON.stringify(s.args ?? {}))}`;
  const when = s.when
    ? `, only if ${s.when.step}${s.when.is ? ` is ${s.when.is}` : ""}${s.when.contains !== undefined ? ` contains "${s.when.contains}"` : ""}`
    : "";
  return `${s.id}: ${what}${when}${s.optional ? " (may fail)" : ""}`;
}

/** What was done and what was not, also when it is not all of it. */
export function renderRun(run: WorkflowRun, events: RunEvent[]): string {
  const state = progress(run, events);
  return run.workflow.steps
    .map((s) => {
      const r = state.get(s.id)!;
      return `- ${s.id}: ${r.state}${r.why ? ` (${r.why})` : ""}${r.tries > 1 ? `, tried ${r.tries} times` : ""}`;
    })
    .join("\n");
}
