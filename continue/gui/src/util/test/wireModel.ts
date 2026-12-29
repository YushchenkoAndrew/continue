/**
 * The way from a compiled request to the server and back, with nothing left out: the extension's own
 * provider class, HTTP, and a stand-in server that records every body and gives scripted answers.
 * What `bodies` holds is what a model would have received.
 */
import type { ChatMessage, ILLM, LLMOptions } from "core";
import { llmFromProviderAndOptions } from "core/llm/llms";
import * as http from "node:http";

/** The OpenAI client looks for a browser when it is made, and the GUI tests have one. */
export function makeLlm(provider: string, options: LLMOptions): ILLM {
  const browser = globalThis.window;
  try {
    (globalThis as any).window = undefined;
    return llmFromProviderAndOptions(provider, options);
  } finally {
    globalThis.window = browser;
  }
}

export interface WireMessage {
  role: string;
  content: string;
  reasoning_content?: string;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}
export interface WireBody {
  messages: WireMessage[];
  tools?: { function: { name: string } }[];
}
export interface Answer {
  content?: string;
  thinking?: string;
  toolCalls?: { id: string; name: string; args: object }[];
}

export function createWire(contextLength: () => number, maxTokens = 4096) {
  const bodies: WireBody[] = [];
  const answers: Answer[] = [];
  const server = http.createServer((q, r) => {
    let raw = "";
    q.on("data", (d) => (raw += d));
    q.on("end", () => {
      bodies.push(JSON.parse(raw));
      const a = answers.shift() ?? { content: "Done." };
      const chunk = (c: object) =>
        `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, ...c }] })}\n\n`;
      const delta = (d: object) => chunk({ delta: d, finish_reason: null });
      r.writeHead(200, { "Content-Type": "text/event-stream" });
      if (a.thinking) r.write(delta({ reasoning_content: a.thinking }));
      if (a.content) r.write(delta({ role: "assistant", content: a.content }));
      if (a.toolCalls?.length)
        r.write(
          delta({
            role: "assistant",
            tool_calls: a.toolCalls.map((c, index) => ({
              index,
              id: c.id,
              type: "function",
              function: { name: c.name, arguments: JSON.stringify(c.args) },
            })),
          }),
        );
      r.end(
        chunk({
          delta: {},
          finish_reason: a.toolCalls?.length ? "tool_calls" : "stop",
        }) + "data: [DONE]\n\n",
      );
    });
  });
  server.unref();
  let ready: Promise<number> | undefined;
  const port = () =>
    (ready ??= new Promise<number>((done) =>
      server.listen(0, "127.0.0.1", () => {
        server.unref();
        done((server.address() as any).port);
      }),
    ));
  let made: { size: number; llm: ILLM } | undefined;
  async function llm(): Promise<ILLM> {
    const at = await port();
    const size = contextLength();
    if (made?.size !== size)
      made = {
        size,
        llm: makeLlm("openai", {
          model: "qwen",
          apiBase: `http://127.0.0.1:${at}/v1/`,
          capabilities: { tools: true },
          contextLength: size,
          completionOptions: { model: "qwen", maxTokens },
        } as LLMOptions),
      };
    return made.llm;
  }
  return {
    bodies,
    async compile(messages: ChatMessage[], options: any) {
      return (await llm()).compileChatMessages(messages, options);
    },
    async *send(messages: ChatMessage[], options: any, answer: Answer) {
      answers.push(answer);
      for await (const chunk of (await llm()).streamChat(
        messages,
        new AbortController().signal,
        options,
        { precompiled: true },
      ))
        yield [chunk];
    },
  };
}
