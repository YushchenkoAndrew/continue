import type { ChatHistoryItem } from "core";
import { describe, expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../context/MockIdeMessenger";
import {
  cancelOpenToolCalls,
  cancelToolCall,
  newSession,
} from "../redux/slices/sessionSlice";
import { setupStore } from "../redux/store";
import { findToolCallById } from "../redux/util";
import { applyAsTransaction } from "./clientTools/multiFileApply";
import { describeChange } from "core/edit/describeChange";
import { editAwaiting, editNotes } from "./proposedEdits";

describe("counts of an edit", () => {
  it("lines that come and go, and the first place", () => {
    expect(describeChange("a\nb\nc\n", "a\nB\nB2\nc\n")).toEqual({
      added: 2,
      removed: 1,
      line: 2,
      hunks: [{ old: 1, new: 1, lines: [" a", "-b", "+B", "+B2", " c"] }],
    });
    expect(describeChange("a\r\nb\r\n", "a\nb\n")).toEqual({
      added: 0,
      removed: 0,
    });
    expect(describeChange("a", "a\nb")).toMatchObject({
      added: 2,
      removed: 1,
    });
    expect(describeChange("a\nb\n", "")).toMatchObject({
      added: 0,
      removed: 2,
      line: 1,
    });
  });

  it("of a large change only an excerpt is kept, and what is missing is counted", () => {
    const lines = (x: string) =>
      Array.from({ length: 500 }, (_, i) => `${x}${i}`).join("\n") + "\n";
    const { added, removed, hunks, left } = describeChange(
      lines("a"),
      lines("b"),
    );
    expect([added, removed]).toEqual([500, 500]);
    const kept = hunks!.flatMap((h) => h.lines).length;
    expect(kept).toBe(60);
    expect(left).toBe(1000 - kept);
    const [long] = describeChange("", "x".repeat(5000)).hunks![0].lines;
    expect(long.length).toBeLessThan(310);
  });
});

/** A patch over two files that the editor shows and waits with. */
async function asked() {
  const messenger = new MockIdeMessenger();
  const posted: any[] = [];
  let finish!: (r: any) => void;
  messenger.post = ((type: string, data: any) =>
    void posted.push([type, data])) as any;
  const request = messenger.request.bind(messenger);
  messenger.request = (async (type: any, data: any) =>
    type === "applyTransaction"
      ? new Promise((r) => (finish = r))
      : request(type, data)) as any;
  vi.spyOn(messenger.ide, "getIdeInfo").mockResolvedValue({
    ideType: "vscode",
  } as any);
  vi.spyOn(messenger.ide, "getWorkspaceDirs").mockResolvedValue([
    "file:///shop",
  ]);
  const store = setupStore({ ideMessenger: messenger });
  store.dispatch(
    newSession({
      sessionId: "one",
      title: "t",
      workspaceDirectory: "",
      history: [
        { message: { role: "user", content: "x" }, contextItems: [] },
        {
          message: { role: "assistant", content: "" },
          contextItems: [],
          toolCallStates: [
            {
              toolCallId: "c1",
              status: "calling",
              parsedArgs: {},
              toolCall: {
                id: "c1",
                type: "function",
                function: { name: "apply_patch", arguments: "{}" },
              },
            },
          ],
        },
      ] as unknown as ChatHistoryItem[],
    }),
  );
  const done = applyAsTransaction(
    "c1",
    "Apply patch",
    [
      {
        filepath: "file:///shop/src/a.ts",
        base: "a\n",
        text: "b\n",
        label: "",
      },
      { filepath: "file:///shop/src/my%20b.ts", text: "new\n", label: "" },
    ],
    {
      dispatch: store.dispatch as any,
      getState: store.getState,
      ideMessenger: messenger,
    },
  );
  await vi.waitFor(() => expect(finish).toBeTruthy());
  const call = () => findToolCallById(store.getState().session.history, "c1");
  const end = async () => {
    finish({ status: "success", done: true, content: { status: "declined" } });
    await done;
  };
  return { store, posted, call, end };
}

describe("several files that wait as one change", () => {
  it("the card gets exactly the files that went to the editor", async () => {
    const { store, call, end } = await asked();
    expect(store.dispatch(editAwaiting("c1", true) as any)).toBe("asked");
    expect(editNotes(call()!)).toEqual({
      awaiting: true,
      proposal: [
        {
          path: "src/a.ts",
          uri: "file:///shop/src/a.ts",
          op: "modify",
          added: 1,
          removed: 1,
          line: 1,
          hunks: [{ old: 1, new: 1, lines: ["-a", "+b"] }],
        },
        {
          path: "src/my b.ts",
          uri: "file:///shop/src/my%20b.ts",
          op: "create",
          added: 1,
          removed: 0,
          line: 1,
          hunks: [{ old: 1, new: 1, lines: ["+new"] }],
        },
      ],
    });
    await end();
  });

  it.each([
    ["rejected", () => cancelToolCall({ toolCallId: "c1" })],
    ["left for a new chat", () => newSession()],
  ])(
    "%s: the editor is told no, and a question after that finds nobody",
    async (_, action) => {
      const { store, posted, end } = await asked();
      store.dispatch(action() as any);
      await vi.waitFor(() =>
        expect(posted).toEqual([
          ["edit/decide", { toolCallId: "c1", accept: false }],
        ]),
      );
      expect(store.dispatch(editAwaiting("c1", true) as any)).toBe("gone");
      await end();
    },
  );

  it("Stop leaves it open, as it leaves the diff of one file open: the user still decides", async () => {
    const { store, posted, call, end } = await asked();
    store.dispatch(cancelOpenToolCalls());
    expect(call()!.status).toBe("calling");
    expect(store.dispatch(editAwaiting("c1", true) as any)).toBe("asked");
    expect(posted).toEqual([]);
    await end();
  });

  it("nothing is sent when the editor has its answer already", async () => {
    const { store, posted, end } = await asked();
    await end();
    store.dispatch(cancelToolCall({ toolCallId: "c1" }));
    await new Promise((r) => setTimeout(r, 450));
    expect(posted).toEqual([]);
  });
});
