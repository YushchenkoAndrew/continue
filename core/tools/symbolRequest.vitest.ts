import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

import { ChatMessage, ToolCall } from "..";
import OpenAI from "../llm/llms/OpenAI";

import { getBaseToolDefinitions } from ".";
import { callTool } from "./callTool";

/**
 * Reading source, as the server sees it: read_file and read_symbol are in the HTTP request body,
 * and one read_symbol call for a name the parser misses comes back with the source in the next
 * request body, without another step of the model. A stand-in answers; no model is involved.
 */

const bodies: any[] = [];
let server: http.Server;
let apiBase = "";
const workspace = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "symbolrequest-")),
);
const file = "src/build.ts";

const sse = (delta: object, finish: string) =>
  [
    { delta, finish_reason: null },
    { delta: {}, finish_reason: finish },
  ]
    .map(
      (c) =>
        `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, ...c }] })}\n\n`,
    )
    .join("") + "data: [DONE]\n\n";

beforeAll(async () => {
  fs.mkdirSync(path.join(workspace, "src"));
  fs.writeFileSync(
    path.join(workspace, file),
    "const x = {{{ ;\nfunction build() {\n  return 'from source';\n}\n",
  );
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      bodies.push(JSON.parse(raw));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        bodies.length === 1
          ? sse(
              {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: {
                      name: "read_symbol",
                      arguments: JSON.stringify({
                        filepath: file,
                        symbol: "build",
                      }),
                    },
                  },
                ],
              },
              "tool_calls",
            )
          : sse({ role: "assistant", content: "Done." }, "stop"),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  apiBase = `http://127.0.0.1:${(server.address() as any).port}/v1/`;
});

afterAll(() => {
  server.close();
  fs.rmSync(workspace, { recursive: true, force: true });
});

it("read_file and read_symbol are sent, and a missed symbol returns its source", async () => {
  const llm = new OpenAI({
    model: "qwen3.5:9b",
    apiBase,
    capabilities: { tools: true },
    contextLength: 32768,
  });
  const tools = getBaseToolDefinitions();
  const request = async (messages: ChatMessage[]) => {
    const calls: ToolCall[] = [];
    for await (const chunk of llm.streamChat(
      messages,
      new AbortController().signal,
      { tools },
    ))
      if (chunk.role === "assistant" && chunk.toolCalls)
        calls.push(...(chunk.toolCalls as ToolCall[]));
    return calls;
  };
  const user: ChatMessage = { role: "user", content: "Explain build" };
  const [call] = await request([user]);

  const sent = Object.fromEntries(
    bodies[0].tools.map((t: any) => [t.function.name, t.function]),
  );
  expect(sent.read_file.parameters.required).toEqual(["filepath"]);
  expect(Object.keys(sent.read_file.parameters.properties)).toEqual(
    expect.arrayContaining(["filepath", "startLine", "endLine"]),
  );
  expect(sent.read_symbol.parameters.properties).toHaveProperty("symbol");

  const ide: any = {
    getWorkspaceDirs: async () => [pathToFileURL(workspace).toString()],
    fileExists: async (u: string) => fs.existsSync(new URL(u).pathname),
    readFile: async (u: string) => fs.readFileSync(new URL(u).pathname, "utf8"),
    getFileStats: async () => ({}),
    languageQuery: async () => ({ supported: false, message: "none" }),
  };
  const tool = tools.find((t) => t.function.name === call.function.name)!;
  const result = await callTool(tool, call, {
    ide,
    tool,
    config: {
      tools,
      selectedModelByRole: { chat: { contextLength: 32768 } },
    },
  } as any);
  expect(result.errorMessage).toBeUndefined();
  await request([
    user,
    { role: "assistant", content: "", toolCalls: [call] },
    {
      role: "tool",
      toolCallId: call.id,
      content: result.contextItems.map((i) => i.content).join("\n"),
    },
  ]);
  const answer = bodies[1].messages.find((m: any) => m.role === "tool");
  const text = JSON.stringify(answer.content);
  expect(text).toContain("Status: FOUND at line 2");
  expect(text).toContain("from source");
});
