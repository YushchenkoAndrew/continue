import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LLMFullCompletionOptions } from "..";
import OpenAI from "./llms/OpenAI";
import { forgetServers, serverSupport } from "./serverSupport";
import { SAMPLE } from "./tokenSample";

// the statistics of the user's machine have nothing to do with this
vi.mock("../data/devdataSqlite", () => ({
  DevDataSqliteDb: { logTokensGenerated: async () => {} },
}));

/** A server that answers `/props` and `/models` as llama.cpp does and keeps the bodies of requests. */
let models: unknown;
let server: http.Server;
let asked: { url: string; auth?: string }[] = [];
let bodies: any[] = [];
let props: [status: number, body: unknown];

beforeEach(async () => {
  forgetServers();
  asked = [];
  bodies = [];
  models = undefined;
  props = [200, { chat_template_caps: { supports_parallel_tool_calls: true } }];
  server = http.createServer((q, r) => {
    let raw = "";
    q.on("data", (d) => (raw += d));
    q.on("end", () => {
      if (q.method === "GET") {
        asked.push({ url: q.url!, auth: q.headers.authorization });
        if (q.url === "/models") {
          r.writeHead(models ? 200 : 404);
          return r.end(JSON.stringify(models ?? {}));
        }
        r.writeHead(props[0], { "Content-Type": "application/json" });
        return r.end(JSON.stringify(props[1]));
      }
      bodies.push(JSON.parse(raw));
      if (q.url === "/tokenize") {
        r.writeHead(200);
        return r.end(JSON.stringify({ tokens: Array(1000).fill(1) }));
      }
      r.writeHead(200, { "Content-Type": "text/event-stream" });
      r.end(
        `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
});
afterEach(() => server.close());

const base = () =>
  `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`;
const llm = (extraBodyProperties?: Record<string, unknown>, more = {}) =>
  new OpenAI({
    model: "qwen4:35b-a3b",
    apiBase: base(),
    capabilities: { tools: true },
    requestOptions: extraBodyProperties ? { extraBodyProperties } : undefined,
    ...more,
  } as any);

describe("the context that is really there", () => {
  const running = (n_ctx: number, more = {}) =>
    [
      200,
      {
        chat_template_caps: { supports_parallel_tool_calls: true },
        default_generation_settings: { n_ctx },
        total_slots: 2,
        build_info: "b7000-abc",
        model_path: "/home/someone/models/secret-name.gguf",
        ...more,
      },
    ] as [number, unknown];

  it("the smaller one of what is configured and what the server has", async () => {
    props = running(24_576);
    const says = await serverSupport(llm(undefined, { contextLength: 65_536 }));
    expect(says).toMatchObject({
      contextLength: 24_576,
      configured: 65_536,
      context: {
        tokens: 24_576,
        from: "running",
        slots: 2,
        build: "b7000-abc",
      },
    });
    // where the files of the user lie is nobody's business
    expect(JSON.stringify(says)).not.toContain("secret-name");
    forgetServers();
    props = running(131_072);
    expect(
      (await serverSupport(llm(undefined, { contextLength: 65_536 })))
        .contextLength,
    ).toBe(65_536);
    // nothing configured: a guess from the name of the model does not count
    forgetServers();
    expect((await serverSupport(llm())).contextLength).toBe(131_072);
  });

  it("a model that is not loaded: what the router will start it with, per slot", async () => {
    props = [400, { error: { message: "model is not running" } }];
    models = {
      data: [
        {
          id: "qwen4-35b-a3b",
          status: {
            value: "unloaded",
            args: [
              "llama-server",
              "--ctx-size",
              "131072",
              "--parallel",
              "2",
              "--cache-type-k",
              "q8_0",
              "--api-key",
              "do-not-tell",
              "--model",
              "/home/someone/x.gguf",
            ],
          },
        },
      ],
    };
    const says = await serverSupport(llm(undefined, { contextLength: 98_304 }));
    expect(says.contextLength).toBe(65_536);
    expect(says.context).toMatchObject({
      from: "arguments",
      flags: { "ctx-size": "131072", "cache-type-k": "q8_0" },
    });
    expect(says.severalCalls.from).toBe("no answer");
    expect(JSON.stringify(says)).not.toMatch(/do-not-tell|someone/);
  });

  it("its tokenizer is asked once, with a text of our own", async () => {
    props = running(32_768);
    const says = await serverSupport(llm());
    expect(says.textFactor).toBeGreaterThan(0.5);
    expect(says.textFactor).toBeLessThan(2);
    await serverSupport(llm());
    expect(bodies).toHaveLength(1);
    expect(bodies[0].content).toBe(SAMPLE);
  });

  it("the model takes the limit over, and gives it back when the server has more again", () => {
    const m = llm(undefined, { contextLength: 65_536 });
    m.useContextOf(16_384);
    expect(m.contextLength).toBe(16_384);
    m.useContextOf(131_072);
    expect(m.contextLength).toBe(65_536);
  });

  // LLAMA_URL=http://localhost:11434/v1 LLAMA_MODEL=… npx vitest run llm/serverSupport
  it.skipIf(!process.env.LLAMA_URL)("of a real llama.cpp server", async () => {
    const says = await serverSupport({
      apiBase: process.env.LLAMA_URL,
      model: process.env.LLAMA_MODEL ?? "",
      configuredContext: 1_000_000,
    } as any);
    console.log(JSON.stringify(says));
    expect(says.context!.tokens).toBeGreaterThan(0);
    expect(says.contextLength).toBe(says.context!.tokens);
    expect(says.textFactor).toBeGreaterThan(0.5);
  });
});

describe("what the server can do", () => {
  it("is taken from /props of the model, without loading it, and asked once", async () => {
    const one = await serverSupport(llm(undefined, { apiKey: "k" }));
    expect(one).toEqual({
      severalCalls: { on: true, from: "template" },
      thinkingBudget: true,
    });
    expect(await serverSupport(llm(undefined, { apiKey: "k" }))).toEqual(one);
    expect(asked).toEqual([
      {
        url: "/props?model=qwen4%3A35b-a3b&autoload=false",
        auth: "Bearer k",
      },
    ]);
  });

  it("a template that has one call per answer is not asked for more", async () => {
    props = [
      200,
      { chat_template_caps: { supports_parallel_tool_calls: false } },
    ];
    expect((await serverSupport(llm())).severalCalls).toEqual({
      on: false,
      from: "template",
    });
  });

  it.each([
    [404, { error: "x" }],
    [200, { default_generation_settings: {} }],
    [200, "text"],
  ])(
    "no useful answer (%s %j) changes nothing and is asked again",
    async (...a) => {
      props = a as typeof props;
      const none = {
        severalCalls: { on: false, from: "no answer" },
        thinkingBudget: false,
      };
      expect(await serverSupport(llm())).toEqual(none);
      expect(await serverSupport(llm())).toEqual(none);
      expect(asked.filter((a) => a.url.startsWith("/props"))).toHaveLength(2);
    },
  );

  it.each([true, false])("the user's own setting wins: %s", async (on) => {
    const says = await serverSupport(llm({ parallel_tool_calls: on }));
    expect(says.severalCalls).toEqual({ on, from: "config" });
  });

  it("a thinking budget of the user is left alone", async () => {
    for (const name of ["thinking_budget_tokens", "reasoning_budget_tokens"])
      expect(await serverSupport(llm({ [name]: 100 }))).toMatchObject({
        thinkingBudget: false,
      });
  });

  it("a server elsewhere is not asked", async () => {
    expect(
      await serverSupport(
        llm(undefined, { apiBase: "https://api.example.com/v1/" }),
      ),
    ).toEqual({
      severalCalls: { on: false, from: "not a local server" },
      thinkingBudget: false,
    });
    expect(asked).toEqual([]);
  });
});

describe("the request body that leaves", () => {
  const tools = [
    {
      type: "function",
      function: { name: "read_file", parameters: { type: "object" } },
    },
  ] as unknown as LLMFullCompletionOptions["tools"];
  const send = async (
    model: OpenAI,
    options: LLMFullCompletionOptions,
  ): Promise<any> => {
    for await (const _ of model.streamChat(
      [{ role: "user", content: "hi" }],
      new AbortController().signal,
      options,
    ));
    return bodies.at(-1);
  };

  it("has one call per answer as long as nobody says otherwise", async () => {
    expect(await send(llm(), { tools })).toMatchObject({
      parallel_tool_calls: false,
    });
  });
  it.each([true, false])("says what was asked for: %s", async (on) => {
    const body = await send(llm(), { tools, parallelToolCalls: on });
    expect(body.parallel_tool_calls).toBe(on);
  });
  it.each([true, false])(
    "extraBodyProperties win over the default and over what was asked for: %s",
    async (on) => {
      const model = llm({ parallel_tool_calls: on });
      expect((await send(model, { tools })).parallel_tool_calls).toBe(on);
      expect(
        (await send(model, { tools, parallelToolCalls: !on }))
          .parallel_tool_calls,
      ).toBe(on);
    },
  );
  it("without tools there is no such field", async () => {
    expect(await send(llm(), { parallelToolCalls: true })).not.toHaveProperty(
      "parallel_tool_calls",
    );
  });
  it("a limit of thinking is there only when it is set", async () => {
    expect(await send(llm(), { tools })).not.toHaveProperty(
      "thinking_budget_tokens",
    );
    expect(await send(llm(), { tools, thinkingBudgetTokens: 0 })).toMatchObject(
      { thinking_budget_tokens: 0 },
    );
    // the user's own number is the one that is sent
    expect(
      await send(llm({ thinking_budget_tokens: 50 }), {
        tools,
        thinkingBudgetTokens: 400,
      }),
    ).toMatchObject({ thinking_budget_tokens: 50 });
  });
});
