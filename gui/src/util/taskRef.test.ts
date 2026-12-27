import { ChatHistoryItem, ToolCallState } from "core";
import { describe, expect, it } from "vitest";
import { taskRefAt, taskRefOfToolCall, turnReport } from "./taskRef";

const user = (id: string, content: string): ChatHistoryItem => ({
  message: { role: "user", content, id } as any,
  contextItems: [],
});

const call = (
  toolCallId: string,
  name: string,
  status: ToolCallState["status"],
  args: object = {},
  output?: string,
): ToolCallState => ({
  toolCallId,
  status,
  toolCall: {
    id: toolCallId,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  },
  parsedArgs: args,
  output: output
    ? [{ name: "Apply Error", description: "", content: output }]
    : undefined,
});

const assistant = (...toolCallStates: ToolCallState[]): ChatHistoryItem => ({
  message: { role: "assistant", content: "", id: "a" } as any,
  contextItems: [],
  toolCallStates,
});

const history = [
  user("u1", "Improve the timeline\nwith details"),
  assistant(call("c1", "multi_edit", "done", { filepath: "a.ts" })),
  user("u2", "now the tests"),
  assistant(call("c2", "create_new_file", "done", { filepath: "a.test.ts" })),
];

describe("the task of an edit", () => {
  it("is the user's request the tool call answers", () => {
    expect(taskRefOfToolCall("s", history, "c1")).toEqual({
      id: "s:u1",
      description: "Improve the timeline",
      sessionId: "s",
      source: "agent",
    });
    expect(taskRefOfToolCall("s", history, "c2")?.id).toBe("s:u2");
  });

  it("follows the message a code block belongs to", () => {
    expect(taskRefAt("s", history, "chat", 1)?.id).toBe("s:u1");
    expect(taskRefAt("s", history, "chat")?.id).toBe("s:u2");
    expect(taskRefAt("s", [], "chat")).toBeUndefined();
  });
});

describe("the end of a turn", () => {
  const turn = (...calls: ToolCallState[]) =>
    turnReport("s", [user("u1", "do it"), assistant(...calls)]);

  it("is not reported while a tool call is waiting or running", () => {
    for (const status of ["generating", "generated", "calling"] as const) {
      expect(
        turn(
          call("c1", "multi_edit", "done"),
          call("c2", "multi_edit", status),
        ),
      ).toBeUndefined();
    }
  });

  it("is not reported for a turn that only read files", () => {
    expect(turn(call("c1", "read_file", "done"))).toBeUndefined();
  });

  it("lists rejected and failed edits with their files", () => {
    expect(
      turn(
        call("c1", "multi_edit", "done", { filepath: "a.ts" }),
        call("c2", "multi_edit", "canceled", { filepath: "b.ts" }),
        call("c3", "multi_edit", "errored", { filepath: "c.ts" }, "stale"),
        call("c4", "run_terminal_command", "errored"),
      ),
    ).toMatchObject({
      outcome: "cancelled",
      attempts: [
        { toolCallId: "c2", status: "rejected", files: ["b.ts"] },
        {
          toolCallId: "c3",
          status: "failed",
          files: ["c.ts"],
          note: "stale",
        },
      ],
    });
  });
});
