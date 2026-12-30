import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LLMFullCompletionOptions } from "..";
import OpenAI from "./llms/OpenAI";
import { forgetServers, serverSupport } from "./serverSupport";

// the statistics of the user's machine have nothing to do with this
vi.mock("../data/devdataSqlite", () => ({
  DevDataSqliteDb: { logTokensGenerated: async () => {} },
}));

/** A server that answers `/props` as llama.cpp does and keeps the bodies of chat requests. */
let server: http.Server;
let asked: { url: string; auth?: string }[] = [];
let bodies: any[] = [];
let props: [status: number, body: unknown];

beforeEach(async () => {
  forgetServers();
  asked = [];
  bodies = [];
  props = [200, { chat_template_caps: { supports_parallel_tool_calls: true } }];
  server = http.createServer((q, r) => {
    let raw = "";
    q.on("data", (d) => (raw += d));
    q.on("end", () => {
      if (q.method === "GET") {
        asked.push({ url: q.url!, auth: q.headers.authorization });
        r.writeHead(props[0], { "Content-Type": "application/json" });
        return r.end(JSON.stringify(props[1]));
      }
      bodies.push(JSON.parse(raw));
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
      expect(asked).toHaveLength(2);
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
