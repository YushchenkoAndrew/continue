/**
 * The way from a compiled request to the server and back, with nothing left out: the extension's own
 * provider class, HTTP, and a stand-in server that records every body and gives scripted answers.
 * What `bodies` holds is what a model would have received.
 */
import type { ChatMessage, ILLM, LLMOptions } from "core";
import { llmFromProviderAndOptions } from "core/llm/llms";
import { takesNoteAfterResults } from "core/llm/noteTemplate";
import { estimateTokens } from "core/util/tokenEstimate";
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
  tools?: { function: { name: string; description?: string } }[];
  parallel_tool_calls?: boolean;
  thinking_budget_tokens?: number;
}
export interface Answer {
  content?: string;
  thinking?: string;
  toolCalls?: { id: string; name: string; args: object | string }[];
  /** All calls in one chunk (default), one after the other in small pieces, or pieces in turns. */
  pieces?: "one-chunk" | "small" | "in-turns";
}

/**
 * The prompt cache of llama.cpp for a model with a recurrent part and a template like Qwen4's: it can
 * go back only to a checkpoint, and has those at the last user message and shortly before the end of
 * each prompt (tools/server/server-context.cpp, with an ubatch of 256). `refuses`: a template that
 * takes no user message after a tool result.
 */
export interface CheckpointServer {
  refuses?: boolean;
}

function checkpointCache() {
  let points: { at: number; tokens: number }[] = [];
  let before = "";
  return (body: WireBody) => {
    let text = "";
    let lastUser = 0;
    for (const m of body.messages) {
      if (m.role === "user") lastUser = text.length;
      text += `<|im_start|>${m.role}\n${m.reasoning_content ?? ""}${m.content ?? ""}${JSON.stringify(m.tool_calls ?? "")}<|im_end|>\n`;
    }
    let same = 0;
    while (same < before.length && before[same] === text[same]) same++;
    before = text;
    points = points.filter((p) => p.at <= same);
    const cached = Math.max(0, ...points.map((p) => p.tokens));
    // about 4 characters are a token here; what counts is on which side of the state it lies
    for (const at of [lastUser, text.length - 1040, text.length - 16])
      if (at > 0)
        points.push({ at, tokens: estimateTokens(text.slice(0, at)) });
    return { cached, tokens: estimateTokens(text) };
  };
}

export function createWire(
  contextLength: () => number,
  maxTokens = 4096,
  checkpoints: () => CheckpointServer | undefined = () => undefined,
) {
  const cache = checkpointCache();
  const bodies: WireBody[] = [];
  const answers: Answer[] = [];
  const server = http.createServer((q, r) => {
    let raw = "";
    q.on("data", (d) => (raw += d));
    q.on("end", () => {
      const like = checkpoints();
      if (q.url?.endsWith("/apply-template")) {
        const { messages } = JSON.parse(raw) as WireBody;
        r.writeHead(like && !like.refuses ? 200 : 500, {
          "Content-Type": "application/json",
        });
        r.end(
          JSON.stringify({
            prompt: messages
              .map((m) => `${m.reasoning_content ?? ""}${m.content}`)
              .join("\n"),
          }),
        );
        return;
      }
      bodies.push(JSON.parse(raw));
      const seen = like && cache(bodies.at(-1)!);
      const a = answers.shift() ?? { content: "Done." };
      const chunk = (c: object) =>
        `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, ...c }] })}\n\n`;
      const delta = (d: object) => chunk({ delta: d, finish_reason: null });
      r.writeHead(200, { "Content-Type": "text/event-stream" });
      if (a.thinking) r.write(delta({ reasoning_content: a.thinking }));
      if (a.content) r.write(delta({ role: "assistant", content: a.content }));
      // as a real server counts: the text a little differently, and what the template adds. Seen
      // with llama.cpp and the template of Qwen3.5: 8683 tokens for what is counted as 5909 here
      const usage = {
        prompt_tokens:
          seen?.tokens ?? Math.round(2500 + estimateTokens(raw) * 1.05),
        ...(seen
          ? { prompt_tokens_details: { cached_tokens: seen.cached } }
          : {}),
        completion_tokens: 1,
        total_tokens: 0,
      };
      const argsOf = (c: { args: object | string }) =>
        typeof c.args === "string" ? c.args : JSON.stringify(c.args);
      if (a.toolCalls?.length && (a.pieces ?? "one-chunk") === "one-chunk")
        r.write(
          delta({
            role: "assistant",
            tool_calls: a.toolCalls.map((c, index) => ({
              index,
              id: c.id,
              type: "function",
              function: { name: c.name, arguments: argsOf(c) },
            })),
          }),
        );
      else if (a.toolCalls?.length) {
        // as llama.cpp does: id and name first, then the arguments without them
        const queues = a.toolCalls.map((c, index) => [
          {
            index,
            id: c.id,
            type: "function",
            function: { name: c.name, arguments: "" },
          },
          ...(argsOf(c).match(/[\s\S]{1,7}/g) ?? []).map((piece) => ({
            index,
            function: { arguments: piece },
          })),
        ]);
        const order =
          a.pieces === "in-turns"
            ? Array.from({ length: Math.max(...queues.map((q) => q.length)) })
                .flatMap((_, i) => queues.map((q) => q[i]))
                .filter(Boolean)
            : queues.flat();
        for (const piece of order) r.write(delta({ tool_calls: [piece] }));
      }
      r.end(
        chunk({
          delta: {},
          finish_reason: a.toolCalls?.length ? "tool_calls" : "stop",
        }) +
          `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [], usage })}\n\n` +
          "data: [DONE]\n\n",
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
    async takesNote(reasoning: boolean) {
      return takesNoteAfterResults(await llm(), reasoning);
    },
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
