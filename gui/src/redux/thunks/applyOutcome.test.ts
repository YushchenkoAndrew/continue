/** What the agent is told when an edit was rejected in the editor or refused. */
import { APPLY_CONFLICT } from "core/edit/constants";
import { describe, expect, it, vi } from "vitest";
import { createMockStore } from "../../util/test/mockStore";
import {
  applyForEditTool,
  handleApplyStateUpdate,
} from "./handleApplyStateUpdate";

vi.mock("./streamResponseAfterToolCall", () => ({
  streamResponseAfterToolCall: vi.fn(() => ({ type: "test/continue" })),
}));

const storeWithCall = () => {
  const store = createMockStore();
  const state = store.getState() as any;
  return createMockStore({
    session: {
      ...state.session,
      id: "s",
      history: [
        {
          message: { role: "user", content: "fix it", id: "u" },
          contextItems: [],
        },
        {
          message: { role: "assistant", content: "", id: "a" },
          contextItems: [],
          toolCallStates: [
            {
              toolCallId: "c",
              status: "calling",
              toolCall: {
                id: "c",
                type: "function",
                function: { name: "multi_edit", arguments: "{}" },
              },
              parsedArgs: { filepath: "a.ts" },
            },
          ],
        },
      ],
    },
  });
};

const toolCall = (store: ReturnType<typeof storeWithCall>) =>
  (store.getState() as any).session.history[1].toolCallStates[0];

describe("an edit that did not happen", () => {
  it("is sent to the editor with its task and tool", async () => {
    const store = storeWithCall();
    const request = vi.spyOn(store.mockIdeMessenger, "request");
    await store.dispatch(
      applyForEditTool({
        toolCallId: "c",
        streamId: "x",
        filepath: "a.ts",
        text: "t",
        base: "b",
      }) as any,
    );
    expect(request).toHaveBeenCalledWith(
      "applyToFile",
      expect.objectContaining({
        base: "b",
        tool: "multi_edit",
        task: {
          id: "s:u",
          description: "fix it",
          sessionId: "s",
          source: "agent",
        },
      }),
    );
  });

  it("reports the reason of a conflict", async () => {
    const store = storeWithCall();
    const request = store.mockIdeMessenger.request.bind(store.mockIdeMessenger);
    vi.spyOn(store.mockIdeMessenger, "request").mockImplementation(
      async (type, data) =>
        type === "applyToFile"
          ? ({
              status: "error",
              error: `${APPLY_CONFLICT} the code to change has been edited.`,
              done: true,
            } as any)
          : request(type, data),
    );
    await store.dispatch(
      applyForEditTool({
        toolCallId: "c",
        streamId: "x",
        filepath: "a.ts",
        text: "t",
      }) as any,
    );
    const call = toolCall(store);
    expect(call.status).toBe("errored");
    expect(call.output).toHaveLength(1);
    expect(call.output[0].content).toContain(
      "not applied: the code to change has been edited.",
    );
  });

  it("is not called a success when every block was rejected", async () => {
    const store = storeWithCall();
    await store.dispatch(
      handleApplyStateUpdate({
        streamId: "x",
        toolCallId: "c",
        status: "closed",
        numDiffs: 0,
        outcome: "rejected",
      }) as any,
    );
    expect(toolCall(store).status).toBe("canceled");
    expect(JSON.stringify(toolCall(store).output ?? [])).not.toContain(
      "Edit Success",
    );
  });

  it("says when only some blocks were accepted", async () => {
    const store = storeWithCall();
    await store.dispatch(
      handleApplyStateUpdate({
        streamId: "x",
        toolCallId: "c",
        status: "closed",
        numDiffs: 0,
        filepath: "file:///a.ts",
        outcome: "partial",
      }) as any,
    );
    expect(toolCall(store).status).toBe("done");
    expect(toolCall(store).output.map((o: any) => o.name)).toContain(
      "Partly Applied",
    );
  });
});
