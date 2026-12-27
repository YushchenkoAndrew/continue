import { JSONContent } from "@tiptap/core";
import {
  AssistantChatMessage,
  InputModifiers,
  ModelDescription,
  PromptLog,
} from "core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockStore, getEmptyRootState } from "../../util/test/mockStore";
import { RootState } from "../store";
import { cancelStream } from "./cancelStream";
import { streamResponseThunk } from "./streamResponse";
import { streamThunkWrapper } from "./streamThunkWrapper";

vi.mock("../util/getBaseSystemMessage", () => ({
  getBaseSystemMessage: vi.fn(() => "You are a helpful assistant."),
}));
vi.mock("uuid", () => ({ v4: vi.fn(() => "mock-uuid-123") }));
vi.mock(
  "../../components/mainInput/TipTapEditor/utils/resolveEditorContent",
  () => ({
    resolveEditorContent: vi.fn(async () => ({
      selectedContextItems: [],
      selectedCode: [],
      content: "Hello",
      legacyCommandWithInput: undefined,
    })),
  }),
);

const model: ModelDescription = {
  title: "local",
  model: "qwen",
  provider: "openai",
  underlyingProviderName: "openai",
  completionOptions: {},
};
const editorState: JSONContent = {
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text: "Hello" }] }],
};
const modifiers: InputModifiers = { useCodebase: false, noContext: true };

function state(): RootState {
  const s = getEmptyRootState();
  s.config.config.selectedModelByRole.chat = model;
  s.session.id = "batching-session";
  s.session.isStreaming = true;
  s.session.history = [
    { message: { id: "1", role: "user", content: "Hello" }, contextItems: [] },
  ];
  return s;
}

beforeEach(() => vi.clearAllMocks());

describe("streaming: state updates are batched without losing text", () => {
  it("delivers every chunk, in order, in far fewer state updates", async () => {
    const store = createMockStore(state());
    store.mockIdeMessenger.responses["llm/compileChat"] = {
      compiledChatMessages: [{ role: "user", content: "Hello" }],
      didPrune: false,
      contextPercentage: 0.1,
    };
    const words = Array.from({ length: 300 }, (_, i) => `w${i} `);
    async function* gen(): AsyncGenerator<AssistantChatMessage[], PromptLog> {
      for (const w of words) yield [{ role: "assistant", content: w }];
      return {
        prompt: "p",
        completion: words.join(""),
        modelProvider: "openai",
        modelTitle: "local",
      };
    }
    store.mockIdeMessenger.llmStreamChat = vi.fn().mockReturnValue(gen());

    await store.dispatch(
      streamResponseThunk({ editorState, modifiers }) as any,
    );

    const updates = store
      .getActions()
      .filter((a) => a.type === "session/streamUpdate")
      .flatMap((a) => a.payload as AssistantChatMessage[])
      .filter((m) => m.role === "assistant");
    const batchesCount = store
      .getActions()
      .filter((a) => a.type === "session/streamUpdate").length;
    expect(updates.map((m) => m.content).join("")).toBe(words.join(""));
    expect(batchesCount).toBeLessThan(10); // was one update per chunk: 300
    expect(batchesCount).toBeGreaterThanOrEqual(2); // first chunk immediately, the rest at the end
  });

  it("an aborted stream stops delivering text", async () => {
    const s = state();
    const store = createMockStore(s);
    store.mockIdeMessenger.responses["llm/compileChat"] = {
      compiledChatMessages: [{ role: "user", content: "Hello" }],
      didPrune: false,
      contextPercentage: 0.1,
    };
    async function* gen(): AsyncGenerator<AssistantChatMessage[], PromptLog> {
      yield [{ role: "assistant", content: "a" }];
      await store.dispatch(cancelStream() as any); // the user pressed stop
      yield [{ role: "assistant", content: "b" }];
      yield [{ role: "assistant", content: "c" }];
      return {
        prompt: "p",
        completion: "abc",
        modelProvider: "openai",
        modelTitle: "local",
      };
    }
    store.mockIdeMessenger.llmStreamChat = vi.fn().mockReturnValue(gen());
    await store.dispatch(
      streamResponseThunk({ editorState, modifiers }) as any,
    );
    const text = store
      .getActions()
      .filter((a) => a.type === "session/streamUpdate")
      .flatMap((a) => a.payload as AssistantChatMessage[])
      .map((m) => m.content)
      .join("");
    expect(text).toBe("a");
    expect(
      store.getActions().some((a) => a.type === "session/abortStream"),
    ).toBe(true);
  });
});

describe("stop while text is waiting in the batcher", () => {
  it("what was waiting for the next flush is not delivered after the stop (it never reached the screen)", async () => {
    const s = state();
    const store = createMockStore(s);
    store.mockIdeMessenger.responses["llm/compileChat"] = {
      compiledChatMessages: [{ role: "user", content: "Hello" }],
      didPrune: false,
      contextPercentage: 0.1,
    };
    async function* gen(): AsyncGenerator<AssistantChatMessage[], PromptLog> {
      yield [{ role: "assistant", content: "a" }]; // shown at once
      yield [{ role: "assistant", content: "b" }]; // waits for the 50 ms flush
      await store.dispatch(cancelStream() as any); // the user presses stop now
      await new Promise((r) => setTimeout(r, 120)); // the flush timer would fire in here
      yield [{ role: "assistant", content: "c" }];
      return {
        prompt: "p",
        completion: "abc",
        modelProvider: "openai",
        modelTitle: "local",
      };
    }
    store.mockIdeMessenger.llmStreamChat = vi.fn().mockReturnValue(gen());
    await store.dispatch(
      streamResponseThunk({ editorState, modifiers }) as any,
    );
    const text = store
      .getActions()
      .filter((a) => a.type === "session/streamUpdate")
      .flatMap((a) => a.payload as AssistantChatMessage[])
      .map((m) => m.content)
      .join("");
    expect(text).toBe("a");
  });
});

describe("streaming scenarios, checked on the conversation that ends up in the store", () => {
  function setup() {
    const store = createMockStore(state());
    store.mockIdeMessenger.responses["llm/compileChat"] = {
      compiledChatMessages: [{ role: "user", content: "Hello" }],
      didPrune: false,
      contextPercentage: 0.1,
    };
    return store;
  }
  const finalText = (store: ReturnType<typeof setup>) =>
    (store.getState() as RootState).session.history
      .filter((h) => h.message.role === "assistant")
      .map((h) =>
        typeof h.message.content === "string" ? h.message.content : "",
      )
      .join("|");
  const done = {
    prompt: "p",
    completion: "",
    modelProvider: "openai",
    modelTitle: "local",
  };

  it("a large response is complete in the conversation when the request ends (final flush)", async () => {
    const store = setup();
    const pieces = Array.from({ length: 5000 }, (_, i) => `t${i} `);
    async function* gen(): AsyncGenerator<AssistantChatMessage[], PromptLog> {
      for (const w of pieces) yield [{ role: "assistant", content: w }];
      return done;
    }
    store.mockIdeMessenger.llmStreamChat = vi.fn().mockReturnValue(gen());
    await store.dispatch(
      streamResponseThunk({ editorState, modifiers }) as any,
    );
    expect(finalText(store)).toBe(pieces.join(""));
  });

  it("text that arrived before a failure is kept, and the failure is reported", async () => {
    const store = setup();
    async function* gen(): AsyncGenerator<AssistantChatMessage[], PromptLog> {
      yield [{ role: "assistant", content: "one " }];
      yield [{ role: "assistant", content: "two " }];
      yield [{ role: "assistant", content: "three" }];
      throw new Error("connection reset");
    }
    store.mockIdeMessenger.llmStreamChat = vi.fn().mockReturnValue(gen());
    await store.dispatch(
      streamResponseThunk({ editorState, modifiers }) as any,
    );
    expect(finalText(store)).toBe("one two three");
    expect((store.getState() as RootState).session.isStreaming).toBe(false);
    expect((store.getState() as any).ui.showDialog).toBe(true); // the error dialog
  });

  it("a stream that ends without a single chunk leaves nothing pending and nothing hanging", async () => {
    const store = setup();
    async function* gen(): AsyncGenerator<AssistantChatMessage[], PromptLog> {
      return done;
    }
    store.mockIdeMessenger.llmStreamChat = vi.fn().mockReturnValue(gen());
    await store.dispatch(
      streamResponseThunk({ editorState, modifiers }) as any,
    );
    expect((store.getState() as RootState).session.isStreaming).toBe(false);
    expect(finalText(store)).toBe("");
  });

  it("two requests right after each other do not mix their text", async () => {
    const store = setup();
    const mk = (tag: string) =>
      async function* (): AsyncGenerator<AssistantChatMessage[], PromptLog> {
        for (let i = 0; i < 40; i++)
          yield [{ role: "assistant", content: `${tag}${i} ` }];
        return done;
      };
    store.mockIdeMessenger.llmStreamChat = vi
      .fn()
      .mockReturnValueOnce(mk("A")())
      .mockReturnValueOnce(mk("B")());
    // the second is sent while the first one's flush timer may still be armed
    await Promise.all([
      store.dispatch(streamResponseThunk({ editorState, modifiers }) as any),
    ]);
    const first = finalText(store);
    await store.dispatch(
      streamResponseThunk({ editorState, modifiers }) as any,
    );
    const all = finalText(store);
    const a = Array.from({ length: 40 }, (_, i) => `A${i} `).join("");
    const b = Array.from({ length: 40 }, (_, i) => `B${i} `).join("");
    expect(first).toBe(a);
    expect(all).toBe(`${a}|${b}`);
  });

  it("text followed by a tool call keeps both, in order, with the call complete", async () => {
    const store = setup();
    async function* gen(): AsyncGenerator<AssistantChatMessage[], PromptLog> {
      yield [{ role: "assistant", content: "Let me look. " }];
      yield [
        {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "read_file", arguments: "" },
            },
          ],
        },
      ];
      for (const piece of ['{"file', 'path":', '"a.ts"}'])
        yield [
          {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "", arguments: piece },
              },
            ],
          },
        ];
      return done;
    }
    store.mockIdeMessenger.llmStreamChat = vi.fn().mockReturnValue(gen());
    await store.dispatch(
      streamResponseThunk({ editorState, modifiers }) as any,
    );
    const h = (store.getState() as RootState).session.history;
    const last = h[h.length - 1];
    expect(
      h.some(
        (x) =>
          x.message.role === "assistant" &&
          String(x.message.content).includes("Let me look."),
      ),
    ).toBe(true);
    const calls = h.flatMap((x) => x.toolCallStates ?? []);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0].toolCall.function.name).toBe("read_file");
    expect(calls[0].toolCall.function.arguments).toBe('{"filepath":"a.ts"}');
    expect(last).toBeDefined();
  });
});

describe("nested stream wrappers save the conversation once", () => {
  it("saves once for a turn with several nested steps (it used to save once per step)", async () => {
    const store = createMockStore(state());
    const step = async (depth: number): Promise<void> => {
      if (depth === 0) return;
      await store.dispatch(streamThunkWrapper(() => step(depth - 1)) as any);
    };
    await store.dispatch(streamThunkWrapper(() => step(5)) as any);
    const saves = store
      .getActions()
      .filter((a) => a.type === "session/saveCurrent/pending");
    expect(saves).toHaveLength(1);
  });

  it("saves again for the next, separate turn", async () => {
    const store = createMockStore(state());
    await store.dispatch(streamThunkWrapper(async () => {}) as any);
    await store.dispatch(streamThunkWrapper(async () => {}) as any);
    expect(
      store
        .getActions()
        .filter((a) => a.type === "session/saveCurrent/pending"),
    ).toHaveLength(2);
  });

  it("parallel inner wrappers do not save; the outer one does", async () => {
    const store = createMockStore(state());
    await store.dispatch(
      streamThunkWrapper(async () => {
        await Promise.all([
          store.dispatch(streamThunkWrapper(async () => {}) as any),
          store.dispatch(streamThunkWrapper(async () => {}) as any),
        ]);
      }) as any,
    );
    expect(
      store
        .getActions()
        .filter((a) => a.type === "session/saveCurrent/pending"),
    ).toHaveLength(1);
  });
});
