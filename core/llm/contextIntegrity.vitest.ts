import { describe, expect, it } from "vitest";

import { ChatMessage } from "..";
import { compileChatMessages } from "./countTokens";
import OpenAI from "./llms/OpenAI";
import { toChatBody } from "./openaiTypeConverters";

const tool = (id: string, words: number): ChatMessage[] => [
  {
    role: "assistant",
    content: "",
    toolCalls: [
      { id, type: "function", function: { name: "f", arguments: "{}" } },
    ],
  },
  { role: "tool", toolCallId: id, content: `${id} ${"word ".repeat(words)}` },
];
const user = (content: string): ChatMessage => ({ role: "user", content });
const fit = (msgs: ChatMessage[], knownContextLength: number) =>
  compileChatMessages({
    modelName: "qwen",
    msgs: [{ role: "system", content: "You help." }, ...msgs],
    knownContextLength,
    maxTokens: 200,
    supportsImages: false,
  });
const shape = (ms: ChatMessage[]) =>
  ms.map((m) => (m.role === "tool" ? m.toolCallId : m.role)).join(" ");

describe("a request that is too long", () => {
  it("loses old results before it loses what the user asked for", () => {
    const r = fit(
      [
        user("an earlier question"),
        { role: "assistant", content: "an earlier answer" },
        user("Write the test for the output field"),
        ...tool("a", 500),
        ...tool("b", 500),
        ...tool("c", 500),
      ],
      1700,
    );
    expect(r.didPrune).toBe(true);
    expect(shape(r.compiledChatMessages)).toBe(
      "system user assistant b assistant c",
    );
    expect(r.compiledChatMessages[1].content).toContain("Write the test");
    expect(r.tokens!.needed).toBeGreaterThan(r.tokens!.available);
  });

  it("cuts attached context, which comes first, not the user's words", () => {
    const r = fit(
      [
        user(
          `${"attached ".repeat(3000)}\nWrite the test for the output field`,
        ),
        ...tool("a", 300),
      ],
      1700,
    );
    expect(shape(r.compiledChatMessages)).toBe("system user assistant a");
    const text = String(r.compiledChatMessages[1].content);
    expect(text).toMatch(/Write the test for the output field$/);
    expect(text.length).toBeLessThan(15000);
  });

  it("never keeps a result without its call", () => {
    for (let size = 900; size < 3000; size += 100) {
      const r = fit(
        [
          user("do it"),
          ...tool("a", 200),
          ...tool("b", 300),
          ...tool("c", 200),
        ],
        size,
      );
      const calls = r.compiledChatMessages.flatMap((m) =>
        m.role === "assistant" ? (m.toolCalls ?? []).map((c) => c.id) : [],
      );
      const results = r.compiledChatMessages.flatMap((m) =>
        m.role === "tool" ? [m.toolCallId] : [],
      );
      expect(results).toEqual(calls);
      expect(results).toContain("c");
    }
  });
});

describe("reasoning between tool calls", () => {
  const messages: ChatMessage[] = [
    user("do it"),
    { role: "thinking", content: "The DTO wraps the answer." },
    ...tool("a", 2),
    ...tool("b", 2),
  ];
  const sent = (apiBase: string) => {
    const llm = new OpenAI({ model: "qwen", apiBase, apiKey: "x" }) as any;
    return toChatBody(
      messages,
      { model: "qwen" },
      {
        includeReasoningContentField: llm.supportsReasoningContentField,
      },
    ).messages.map((m: any) => m.reasoning_content);
  };

  it("goes to a local server where there is some, and to no other", () => {
    expect(sent("http://localhost:11434/v1/")).toEqual([
      undefined,
      "The DTO wraps the answer.",
      undefined,
      undefined,
      undefined,
    ]);
    expect(sent("http://192.168.1.5:8080/v1/")[1]).toBeDefined();
    expect(sent("https://api.openai.com/v1/").some(Boolean)).toBe(false);
  });
});
