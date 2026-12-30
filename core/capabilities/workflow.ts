/** Reads and checks the definition of a workflow: YAML, one file each. */
import * as YAML from "yaml";
import type { Check, Workflow, WorkflowStep } from "./types";
import { references } from "./workflowRun";

const MAX_STEPS = 30;
const STEP_ID = /^[a-z][a-z0-9-]{0,30}$/;
const INPUT = /^[a-zA-Z]\w{0,30}$/;
const STEP_KEYS = new Set([
  "id",
  "tool",
  "args",
  "do",
  "ask",
  "needs",
  "when",
  "expect",
  "optional",
]);
/** They change what there is, or start another run: not from inside of one. */
const NOT_IN_A_WORKFLOW = new Set([
  "run_workflow",
  "draft_capability",
  "change_capability",
  "ask_user",
]);

const isObject = (x: unknown): x is Record<string, any> =>
  !!x && typeof x === "object" && !Array.isArray(x);
const strings = (x: unknown): string[] =>
  (Array.isArray(x) ? x : x === undefined ? [] : [x]).map(String);

export function parseWorkflow(text: string): {
  workflow?: Workflow;
  problems: string[];
} {
  const problems: string[] = [];
  let raw: unknown;
  try {
    raw = YAML.parse(text, { maxAliasCount: 10 });
  } catch (e) {
    return { problems: [`not valid YAML: ${(e as Error).message}`] };
  }
  if (!isObject(raw)) return { problems: ["the file must be an object"] };
  if (!Array.isArray(raw.steps) || raw.steps.length === 0)
    return { problems: ["steps must be a list with at least one step"] };
  if (raw.steps.length > MAX_STEPS)
    problems.push(`more than ${MAX_STEPS} steps`);

  const steps = raw.steps.map((s: any, i: number): WorkflowStep => {
    const at = `step ${isObject(s) && s.id ? `"${s.id}"` : i + 1}`;
    if (!isObject(s)) {
      problems.push(`${at} must be an object`);
      return { id: `step-${i + 1}`, needs: [] };
    }
    for (const k of Object.keys(s))
      if (!STEP_KEYS.has(k))
        problems.push(
          `${at}: unknown field "${k}"; known are ${[...STEP_KEYS].join(", ")}`,
        );
    if (!STEP_ID.test(String(s.id ?? "")))
      problems.push(
        `${at}: id must be lower case letters, digits and -, for example "find-test"`,
      );
    const kinds = ["tool", "do", "ask"].filter((k) => s[k] !== undefined);
    if (kinds.length !== 1)
      problems.push(
        `${at} needs exactly one of tool (with args), do (work for the agent, in words) or ask (a question to the user)`,
      );
    if (s.args !== undefined && !isObject(s.args))
      problems.push(`${at}: args must be an object`);
    if (s.when !== undefined) {
      if (!isObject(s.when) || typeof s.when.step !== "string")
        problems.push(
          `${at}: when must be { step: "id", is: ok|failed } or { step: "id", contains: "text" }`,
        );
      else if (s.when.is !== undefined && !["ok", "failed"].includes(s.when.is))
        problems.push(`${at}: when.is must be ok or failed`);
      else if (s.when.is === undefined && s.when.contains === undefined)
        problems.push(`${at}: when needs is or contains`);
    }
    if (s.expect !== undefined) {
      if (!isObject(s.expect))
        problems.push(
          `${at}: expect must be { contains: "text" } or { tests: passed }`,
        );
      else if (s.expect.tests !== undefined && s.expect.tests !== "passed")
        problems.push(`${at}: expect.tests can only be passed`);
    }
    const when = isObject(s.when) ? s.when : undefined;
    // one after the other, unless it says that it needs less
    const previous = i > 0 ? raw.steps[i - 1]?.id : undefined;
    const needs = new Set(
      s.needs === undefined
        ? previous
          ? [String(previous)]
          : []
        : strings(s.needs),
    );
    if (when?.step) needs.add(String(when.step));
    return {
      id: String(s.id ?? `step-${i + 1}`),
      ...(s.tool !== undefined && { tool: String(s.tool), args: s.args ?? {} }),
      ...(s.do !== undefined && { do: String(s.do) }),
      ...(s.ask !== undefined && { ask: String(s.ask) }),
      needs: [...needs],
      ...(when && {
        when: {
          step: String(when.step),
          ...(when.is && { is: when.is }),
          ...(when.contains !== undefined && {
            contains: String(when.contains),
          }),
        },
      }),
      ...(isObject(s.expect) && {
        expect: {
          ...(s.expect.contains !== undefined && {
            contains: strings(s.expect.contains),
          }),
          ...(s.expect.tests && { tests: "passed" as const }),
        },
      }),
      ...(s.optional === true && { optional: true }),
    };
  });

  const inputs: Workflow["inputs"] = {};
  if (raw.inputs !== undefined && !isObject(raw.inputs))
    problems.push('inputs must be an object: { file: { description: "…" } }');
  else
    for (const [name, v] of Object.entries(raw.inputs ?? {})) {
      if (!INPUT.test(name))
        problems.push(`input "${name}" is not a usable name`);
      const o = isObject(v) ? v : { description: String(v ?? "") };
      inputs[name] = {
        ...(o.description && { description: String(o.description) }),
        ...(o.default !== undefined
          ? { default: String(o.default) }
          : { required: o.required !== false }),
      };
    }

  return {
    workflow: {
      name: String(raw.name ?? ""),
      description: String(raw.description ?? "").trim(),
      version: String(raw.version ?? ""),
      inputs,
      steps,
    },
    problems,
  };
}

/** A step that needs itself, however far around. */
function circle(steps: WorkflowStep[]): string[] | undefined {
  const by = new Map(steps.map((s) => [s.id, s]));
  const done = new Set<string>();
  const visit = (id: string, path: string[]): string[] | undefined => {
    if (path.includes(id)) return [...path.slice(path.indexOf(id)), id];
    if (done.has(id)) return undefined;
    for (const n of by.get(id)?.needs ?? []) {
      const found = visit(n, [...path, id]);
      if (found) return found;
    }
    done.add(id);
    return undefined;
  };
  for (const s of steps) {
    const found = visit(s.id, []);
    if (found) return found;
  }
  return undefined;
}

export interface KnownTool {
  name: string;
  readonly: boolean;
  parameters?: Record<string, any>;
}

/** Everything that can be known about a workflow without running it. */
export function checkWorkflow(
  w: Workflow,
  tools: KnownTool[],
): { checks: Check[]; readOnly: string[] } {
  const ids = w.steps.map((s) => s.id);
  const wrong: Record<"steps" | "tools" | "values", string[]> = {
    steps: [],
    tools: [],
    values: [],
  };
  for (const id of new Set(ids))
    if (ids.filter((x) => x === id).length > 1)
      wrong.steps.push(`"${id}" is there twice`);
  for (const s of w.steps)
    for (const n of s.needs)
      if (!ids.includes(n))
        wrong.steps.push(`"${s.id}" needs "${n}", which does not exist`);
  const round = circle(w.steps);
  if (round)
    wrong.steps.push(`steps wait for each other: ${round.join(" → ")}`);

  /** All that is over for certain when this step begins. */
  const before = (id: string, seen = new Set<string>()): Set<string> => {
    for (const n of w.steps.find((s) => s.id === id)?.needs ?? [])
      if (!seen.has(n)) before(n, seen.add(n));
    return seen;
  };
  const known = new Map(tools.map((t) => [t.name, t]));
  const readOnly = new Set<string>();
  for (const s of w.steps) {
    if (s.tool) {
      const t = known.get(s.tool);
      if (NOT_IN_A_WORKFLOW.has(s.tool))
        wrong.tools.push(
          `"${s.id}": ${s.tool} cannot be a step${s.tool === "ask_user" ? "; use ask" : ""}`,
        );
      else if (!t)
        wrong.tools.push(
          `"${s.id}": there is no tool "${s.tool}", or it is switched off`,
        );
      else {
        if (t.readonly) readOnly.add(t.name);
        const p = t.parameters;
        for (const r of p?.required ?? [])
          if (!(r in (s.args ?? {})))
            wrong.values.push(`"${s.id}": ${s.tool} needs ${r}`);
        for (const a of Object.keys(s.args ?? {}))
          if (p?.properties && !(a in p.properties))
            wrong.values.push(
              `"${s.id}": ${s.tool} has no argument ${a}; it takes ${Object.keys(p.properties).join(", ") || "none"}`,
            );
      }
    }
    if (s.expect?.tests && s.tool !== "run_tests")
      wrong.values.push(`"${s.id}": expect.tests is for run_tests only`);
    const earlier = before(s.id);
    for (const r of references([s.args, s.do, s.ask])) {
      const [where, name] = r.split(".");
      if (where === "inputs") {
        if (!(name in w.inputs))
          wrong.values.push(`"${s.id}" uses {{${r}}}, which is not an input`);
      } else if (where !== "steps")
        wrong.values.push(
          `"${s.id}" uses {{${r}}}; only {{inputs.name}} and {{steps.id}} exist`,
        );
      else if (!earlier.has(name))
        wrong.values.push(
          `"${s.id}" uses the result of "${name}", which is not over by then; add it to needs`,
        );
    }
  }
  const check = (name: string, w: string[], fine?: string): Check => ({
    name,
    ok: w.length === 0,
    detail: w.length ? w.join("; ") : fine,
  });
  const parallel = w.steps.filter((s) => s.tool && readOnly.has(s.tool)).length;
  return {
    checks: [
      check(
        "Steps",
        wrong.steps,
        `${w.steps.length} steps, ${parallel} only read`,
      ),
      check("Tools", wrong.tools),
      check("Values", wrong.values),
    ],
    readOnly: [...readOnly],
  };
}
