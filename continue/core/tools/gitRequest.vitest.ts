import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ChatMessage, ToolCall } from "..";
import { clearRepoCache } from "../git/gitCore";
import OpenAI from "../llm/llms/OpenAI";
import { modelSupportsNativeTools } from "../llm/toolSupport";

import { getBaseToolDefinitions } from ".";
import { GIT_TOOL_NAMES } from "./builtIn";
import { callTool } from "./callTool";

/**
 * The whole path of a Git tool against a stand-in for llama.cpp: the schemas in the HTTP request
 * body, the model's tool call, dispatch, execution on a real repository, and the result in the
 * next request body. No inference server is needed.
 */

const bodies: any[] = [];
let server: http.Server;
let apiBase = "";

const workspace = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "gitrequest-")),
);
const repo = path.join(workspace, "focal-api");

const sse = (delta: object, finish: string) =>
  `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n` +
  `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\n` +
  "data: [DONE]\n\n";

beforeAll(async () => {
  fs.mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      stdio: "ignore",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: os.devNull,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Ann",
        GIT_AUTHOR_EMAIL: "ann@example.com",
        GIT_COMMITTER_NAME: "Ann",
        GIT_COMMITTER_EMAIL: "ann@example.com",
      },
    });
  git("init", "-q", "-b", "develop");
  fs.writeFileSync(path.join(repo, "a.ts"), "1\n");
  git("add", "-A");
  git("commit", "-q", "-m", "feat: supplier timeline");
  clearRepoCache();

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
                    function: { name: "git_log", arguments: '{"limit":20}' },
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

async function run(llm: OpenAI, messages: ChatMessage[], tools: any[]) {
  const calls: ToolCall[] = [];
  for await (const chunk of llm.streamChat(
    messages,
    new AbortController().signal,
    { tools },
  )) {
    if (chunk.role === "assistant" && chunk.toolCalls) {
      calls.push(...(chunk.toolCalls as ToolCall[]));
    }
  }
  return calls;
}

describe("Git tools over an OpenAI-compatible request", () => {
  it("sends the schemas, runs the call and returns the result to the model", async () => {
    // as in config.yaml: provider openai, capabilities [tool_use]
    const llm = new OpenAI({
      model: "qwen3.5:9b",
      apiBase,
      capabilities: { tools: true },
      contextLength: 32768,
    });
    expect(
      modelSupportsNativeTools({
        provider: "openai",
        model: llm.model,
        capabilities: llm.capabilities,
      } as any),
    ).toBe(true);

    const tools = getBaseToolDefinitions();
    const messages: ChatMessage[] = [
      {
        role: "user",
        content: "Show me the last 20 commits and the current branch.",
      },
    ];
    const [call] = await run(llm, messages, tools);

    const sent: any[] = bodies[0].tools.map((t: any) => t.function);
    for (const name of GIT_TOOL_NAMES) {
      const schema = sent.find((f) => f.name === name);
      expect(schema, name).toBeDefined();
      expect(schema.description.length).toBeGreaterThan(40);
      expect(schema.parameters.type).toBe("object");
    }
    expect(
      sent.find((f) => f.name === "git_log").parameters.properties.limit.type,
    ).toBe("number");

    expect(call.function.name).toBe("git_log");
    const tool = tools.find((t) => t.function.name === call.function.name)!;
    const result = await callTool(tool, call, {
      ide: {
        getWorkspaceDirs: async () => [pathToFileURL(workspace).toString()],
        getCurrentFile: async () => undefined,
      },
    } as any);
    expect(result.errorMessage).toBeUndefined();
    const content = result.contextItems[0].content;
    expect(content).toContain(`repo: focal-api at ${repo}`);
    expect(content).toContain("commits of branch develop");
    expect(content).toContain("feat: supplier timeline");

    await run(
      llm,
      [
        ...messages,
        { role: "assistant", content: "", toolCalls: [call] },
        { role: "tool", content, toolCallId: call.id! },
      ],
      tools,
    );
    const toolMessage = bodies[1].messages.find((m: any) => m.role === "tool");
    expect(toolMessage.content).toContain("feat: supplier timeline");
  });
});
