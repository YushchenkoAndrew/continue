import type { ToolPolicy } from "@continuedev/terminal-security";
import { runWorkflowTool } from "../tools/definitions/capabilities";
import { describe, expect, it } from "vitest";
import type { WorkflowRun } from "./types";
import { checkWorkflow, parseWorkflow } from "./workflow";
import {
  callIdOf,
  nextOf,
  progress,
  renderRun,
  type RunEvent,
  stepOfCall,
} from "./workflowRun";

const TOOLS = [
  {
    name: "grep_search",
    readonly: true,
    parameters: { properties: { query: {} }, required: ["query"] },
  },
  {
    name: "read_file",
    readonly: true,
    parameters: { properties: { filepath: {} }, required: ["filepath"] },
  },
  {
    name: "multi_edit",
    readonly: false,
    parameters: {
      properties: { filepath: {}, edits: {} },
      required: ["filepath", "edits"],
    },
  },
  {
    name: "run_tests",
    readonly: false,
    parameters: { properties: { files: {} } },
  },
  {
    name: "run_terminal_command",
    readonly: false,
    parameters: { properties: { command: {} }, required: ["command"] },
  },
  { name: "json_tool", readonly: true, parameters: { properties: {} } },
  { name: "run_workflow", readonly: false },
];
function run(steps: string, inputs: Record<string, string> = {}): WorkflowRun {
  const text = `name: w\ndescription: d\nversion: 1.0.0\ninputs: { file: { default: a.ts } }\nsteps:\n${steps}`;
  const { workflow, problems } = parseWorkflow(text);
  expect(problems).toEqual([]);
  const { checks, readOnly } = checkWorkflow(workflow!, TOOLS);
  expect(checks.filter((c) => !c.ok)).toEqual([]);
  return {
    id: "r1",
    workflow: workflow!,
    hash: "h",
    inputs: { file: "a.ts", ...inputs },
    readOnly,
  };
}
const wrong = (steps: string) => {
  const { workflow, problems } = parseWorkflow(`name: w\nsteps:\n${steps}`);
  return [
    ...problems,
    ...(workflow ? checkWorkflow(workflow, TOOLS).checks : [])
      .filter((c) => !c.ok)
      .map((c) => c.detail),
  ].join("; ");
};
const did = (
  step: string,
  status: "done" | "failed" | "stopped" | "running" = "done",
  text = "",
  tests?: string,
): RunEvent => ({ type: "call", step, status, text, tests });
const calls = (r: WorkflowRun, e: RunEvent[]) => {
  const n = nextOf(r, e);
  return n.do === "calls"
    ? n.calls.map((c) => c.step)
    : n.do === "model"
      ? [`model:${n.step.id}`]
      : [n.do];
};
const states = (r: WorkflowRun, e: RunEvent[]) =>
  Object.fromEntries([...progress(r, e)].map(([k, v]) => [k, v.state]));

describe("what comes next", () => {
  const w = run(`
  - { id: a, tool: grep_search, args: { query: x } }
  - { id: b, tool: read_file, args: { filepath: y }, needs: [] }
  - { id: edit, tool: multi_edit, args: { filepath: y, edits: [] }, needs: [a, b] }
  - { id: test, tool: run_tests, expect: { tests: passed } }
  - { id: why, do: "Explain {{steps.test}}", when: { step: test, is: failed } }
  - { id: end, do: Report, needs: [test, why], when: { step: test, is: ok } }`);

  it("what only reads runs together, the rest in order and alone", () => {
    expect(calls(w, [])).toEqual(["a", "b"]);
    expect(calls(w, [did("a"), did("b", "running")])).toEqual(["wait"]);
    expect(calls(w, [did("a"), did("b")])).toEqual(["edit"]);
    const all = [did("a"), did("b"), did("edit")];
    expect(calls(w, all)).toEqual(["test"]);
    expect(calls(w, [...all, did("test", "done", "ok", "passed")])).toEqual([
      "model:end",
    ]);
  });

  it("a test run that did not pass has failed, also where the definition does not ask", () => {
    const bare = run(`
  - { id: test, tool: run_tests }
  - { id: why, do: Explain, when: { step: test, is: failed } }`);
    for (const how of ["failed", "timed_out", "no_tests", "unknown", undefined])
      expect(calls(bare, [did("test", "done", "x", how)])).toEqual([
        "model:why",
      ]);
    expect(states(bare, [did("test", "done", "x", "passed")])).toEqual({
      test: "done",
      why: "left out",
    });
  });

  it("no test runs after an edit that did not happen", () => {
    const e = [did("a"), did("b"), did("edit", "failed", "not found")];
    expect(calls(w, e)).toEqual(["finished"]);
    expect(states(w, e)).toEqual({
      a: "done",
      b: "done",
      edit: "failed",
      test: "blocked",
      why: "blocked",
      end: "blocked",
    });
    expect(nextOf(w, e)).toEqual({ do: "finished", ok: false });
    expect(renderRun(w, e)).toContain("- test: blocked (needs edit)");
  });

  it("tests that failed are a failed step, though the call worked; a condition reacts to it", () => {
    const e = [
      did("a"),
      did("b"),
      did("edit"),
      did("test", "done", "1 failed", "failed"),
    ];
    const next = nextOf(w, e);
    expect(next).toMatchObject({
      do: "model",
      step: { id: "why" },
      text: "Explain 1 failed",
    });
    const after = [
      ...e,
      { type: "report", step: "why", ok: true, text: "the seed" } as const,
    ];
    expect(states(w, after)).toMatchObject({ why: "done", end: "left out" });
    expect(nextOf(w, after)).toEqual({ do: "finished", ok: false });
  });

  it("a result that does not say how the tests ended is not a pass", () => {
    const e = [did("a"), did("b"), did("edit"), did("test", "done", "?")];
    expect(progress(w, e).get("test")).toMatchObject({
      state: "failed",
      why: expect.stringContaining("does not say"),
    });
  });

  it("Stop halts it; resumed, what was stopped runs again and what was done does not", () => {
    const e: RunEvent[] = [
      did("a"),
      did("b"),
      did("edit"),
      did("test", "stopped"),
    ];
    expect(calls(w, e)).toEqual(["stopped"]);
    e.push({ type: "resume" });
    const next = nextOf(w, e);
    expect(next).toMatchObject({
      do: "calls",
      calls: [{ step: "test", id: "wf_r1_test_2" }],
    });
  });

  it("a failure is tried again only when it is asked for, and not for ever", () => {
    const one = run(
      `  - { id: t, tool: run_tests, expect: { tests: passed } }`,
    );
    const e: RunEvent[] = [];
    for (let i = 0; i < 3; i++) {
      expect(calls(one, e)).toEqual(["t"]);
      e.push(did("t", "done", "", "failed"));
      expect(calls(one, e)).toEqual(["finished"]);
      e.push({ type: "resume" });
    }
    expect(calls(one, e)).toEqual(["finished"]);
  });

  it("what may fail lets the others go on; a question that is answered with no does not", () => {
    const x = run(`
  - { id: a, tool: grep_search, args: { query: x }, optional: true }
  - { id: ok, ask: "Go on with {{inputs.file}}?" }
  - { id: b, tool: run_tests }`);
    const failed = did("a", "failed", "no");
    const q = nextOf(x, [failed]);
    expect(q).toMatchObject({
      calls: [
        {
          tool: "ask_user",
          args: { questions: [{ question: "Go on with a.ts?" }] },
        },
      ],
    });
    const said = (a: string) =>
      did("ok", "done", `Q1: Go on? Continue or Stop\nA1: ${a}`);
    expect(calls(x, [failed, said("Continue")])).toEqual(["b"]);
    expect(calls(x, [failed, said("Stop")])).toEqual(["finished"]);
    expect(calls(x, [failed, said("Do not Continue here")])).toEqual([
      "finished",
    ]);
    expect(
      nextOf(x, [failed, said("Continue"), did("b", "done", "", "passed")]),
    ).toEqual({
      do: "finished",
      ok: true,
    });
  });
});

describe("values", () => {
  it("results are put in with their type, and quoted in a command", () => {
    const w = run(
      `
  - { id: j, tool: json_tool }
  - { id: r, tool: run_tests, args: { files: "{{steps.j.files}}" } }
  - { id: c, tool: run_terminal_command, args: { command: "wc -l {{inputs.file}}" } }`,
      { file: "a b.ts; rm -rf /" },
    );
    const j = did("j", "done", '{"files":["x.ts","y.ts"]}\n\n[E4]');
    expect(nextOf(w, [j])).toMatchObject({
      calls: [{ args: { files: ["x.ts", "y.ts"] } }],
    });
    const c = nextOf(w, [j, did("r", "done", "", "passed")]);
    expect(c).toMatchObject({
      calls: [{ args: { command: 'wc -l "a b.ts; rm -rf /"' } }],
    });
  });
  it("a value that is not there stops the step, instead of an empty one", () => {
    const w = run(`
  - { id: j, tool: json_tool }
  - { id: r, tool: read_file, args: { filepath: "{{steps.j.path}}" } }`);
    expect(nextOf(w, [did("j", "done", "just text")])).toMatchObject({
      calls: [{ problem: expect.stringContaining("steps.j.path") }],
    });
  });
});

describe("what is wrong is found before it runs", () => {
  it.each([
    ["  - { id: a, tool: no_such }", /there is no tool "no_such"/],
    ["  - { id: a, tool: grep_search }", /grep_search needs query/],
    [
      "  - { id: a, tool: grep_search, args: { query: x, cwd: y } }",
      /has no argument cwd/,
    ],
    [
      "  - { id: a, do: x, needs: [b] }\n  - { id: b, do: y, needs: [a] }",
      /wait for each other: a → b → a/,
    ],
    ["  - { id: a, do: x, needs: [a] }", /a → a/],
    ["  - { id: a, do: x, needs: [zz] }", /which does not exist/],
    ["  - { id: a, do: x }\n  - { id: a, do: y }", /there twice/],
    [
      "  - { id: a, tool: run_workflow, args: { name: w } }",
      /cannot be a step/,
    ],
    ["  - { id: a, do: x, tool: read_file }", /exactly one of/],
    ["  - { id: a, do: '{{inputs.q}}' }", /not an input/],
    [
      "  - { id: a, do: '{{steps.b}}', needs: [] }\n  - { id: b, do: y, needs: [] }",
      /not over by then/,
    ],
    ["  - { id: a, do: x, loop: 3 }", /unknown field "loop"/],
    ["  - { id: A b, do: x }", /id must be/],
    ["  - { id: a, do: x, when: { step: b } }", /needs is or contains/],
  ])("%s", (steps, why) => expect(wrong(steps)).toMatch(why));

  it("not YAML, no steps, too many", () => {
    expect(parseWorkflow("a: [").problems[0]).toMatch(/not valid YAML/);
    expect(parseWorkflow("name: x").problems[0]).toMatch(/steps must be/);
    expect(
      wrong(
        Array.from({ length: 31 }, (_, i) => `  - { id: s${i}, do: x }`).join(
          "\n",
        ),
      ),
    ).toMatch(/more than 30/);
  });
});

it("a call says which step it is", () => {
  expect(stepOfCall(callIdOf("ab12", "find-test", 2))).toEqual({
    run: "ab12",
    step: "find-test",
  });
  expect(stepOfCall("call_123")).toBeUndefined();
});

it("only the start is asked about, whatever the settings say; what follows is asked about if the user wants so", () => {
  const ask = (base: ToolPolicy, args: object) =>
    runWorkflowTool.evaluateToolCallPolicy!(base, args as any);
  const base = runWorkflowTool.defaultToolPolicy!;
  // the chat takes the stricter of the two: a default that asks could not be made milder
  expect(base).toBe("allowedWithoutPermission");
  expect(ask(base, { name: "x" })).toBe("allowedWithPermission");
  expect(ask(base, { resume: true })).toBe("allowedWithoutPermission");
  expect(ask(base, { step: "a", ok: true })).toBe("allowedWithoutPermission");
  expect(ask("allowedWithPermission", { resume: true })).toBe(
    "allowedWithPermission",
  );
  expect(ask("disabled", { name: "x" })).toBe("disabled");
});
