import type { ChatHistoryItem } from "core";
import { expect, it } from "vitest";
import { deriveAgentRun } from "./agentRun";

const call = (name: string, readonly = false) => ({
  message: { role: "assistant", content: "" },
  contextItems: [],
  toolCallStates: [
    {
      toolCallId: name,
      toolCall: { id: name, type: "function", function: { name } },
      status: "done",
      tool: { readonly, function: { name } },
    },
  ],
});
const text = (role: string, content: string) => ({
  message: { role, content },
  contextItems: [],
});
const run = (...items: unknown[]) =>
  deriveAgentRun(
    [text("user", "Go"), ...items] as unknown as ChatHistoryItem[],
    false,
  )!;
const shown = (r: ReturnType<typeof run>) =>
  r.steps.map((s) => `${s.label}: ${s.state}`);

it("a turn that only ran tests implemented and reviewed nothing", () => {
  const r = run(call("run_tests"), text("assistant", "One failed."));
  expect(r.status).toBe("completed");
  expect(shown(r)).toEqual([
    "Analyze the request and the code: done",
    "Run the tests and checks: done",
    "Report what was done: done",
  ]);
  expect(r.done).toBe(r.total);
});

it("finished without a plan: no plan is left in progress", () => {
  const r = run(
    call("read_file", true),
    call("multi_edit"),
    call("run_tests"),
    text("assistant", "Changed."),
  );
  expect(r.status).toBe("completed");
  expect(shown(r)).toEqual([
    "Analyze the request and the code: done",
    "Implement the changes: done",
    "Review the changes: done",
    "Report what was done: done",
  ]);
});

it("while it goes on, the plan is still to come", () => {
  expect(shown(run(call("read_file", true)))).toContain(
    "Create the implementation plan: active",
  );
});
