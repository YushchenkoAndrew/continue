import { ModelDescription } from "core";
import { GIT_TOOLS_INSTRUCTION } from "core/llm/defaultSystemMessages";
import { getBaseToolDefinitions, serializeTool } from "core/tools";
import { GIT_TOOL_NAMES } from "core/tools/builtIn";
import { describe, expect, it, vi } from "vitest";
import { createMockStore, getEmptyRootState } from "../../util/test/mockStore";
import { selectActiveTools } from "../selectors/selectActiveTools";
import { RootState } from "../store";
import { streamNormalInput } from "./streamNormalInput";

/**
 * What the model is offered, per mode and request. The tool list and system message are read from
 * the request the thunk builds, not from the registry. (core/tools/gitRequest.vitest.ts covers the
 * other half: these tools in the HTTP body sent to an OpenAI-compatible server.)
 */

const localModel: ModelDescription = {
  title: "Qwen3.5 9B",
  provider: "openai",
  underlyingProviderName: "openai",
  model: "qwen3.5:9b",
  capabilities: { tools: true },
};

const allTools = getBaseToolDefinitions().map(serializeTool);
const GIT = [...GIT_TOOL_NAMES].sort();

const COMMON_REQUESTS = [
  "Show me the last 20 commits and the current branch.",
  "What changed recently?",
  "What branch are we on?",
  "Who changed this line?",
  // none of these words used to turn the Git tools on
  "Summarise where I left off in focal-api",
  "Is anything still not pushed?",
];

function setup(
  mode: "chat" | "plan" | "agent",
  text: string,
  model: ModelDescription = localModel,
) {
  const state = getEmptyRootState();
  state.session.id = `git-${mode}`;
  state.session.mode = mode;
  state.session.isStreaming = true;
  state.session.history = [
    { message: { id: "1", role: "user", content: text }, contextItems: [] },
    { message: { id: "2", role: "assistant", content: "" }, contextItems: [] },
  ];
  state.config.config.tools = allTools;
  state.config.config.selectedModelByRole.chat = model;
  state.ui.toolSettings = {};
  const store = createMockStore(state);
  const messenger = store.mockIdeMessenger;
  messenger.responses["llm/compileChat"] = {
    compiledChatMessages: [{ role: "user", content: text }],
    didPrune: false,
    contextPercentage: 0.1,
  };
  return { store, messenger };
}

/** Runs one model step and returns what was put into the request. */
async function request(
  mode: "chat" | "plan" | "agent",
  text: string,
  model?: ModelDescription,
) {
  const { store, messenger } = setup(mode, text, model);
  const spy = vi.spyOn(messenger, "request");
  messenger.llmStreamChat = vi.fn().mockImplementation(async function* () {
    yield [{ role: "assistant", content: "ok" }];
  });
  await store.dispatch(streamNormalInput({}) as any);
  const sent = spy.mock.calls.find(
    (c) => c[0] === "llm/compileChat",
  )![1] as any;
  return {
    tools: ((sent.options.tools ?? []) as { function: { name: string } }[]).map(
      (t) => t.function.name,
    ),
    system: String(sent.messages[0].content),
  };
}

describe("Git tools in the request sent to the model", () => {
  it("Agent mode always carries every Git tool and the instruction", async () => {
    for (const text of COMMON_REQUESTS) {
      const { tools, system } = await request("agent", text);
      expect(tools, text).toEqual(expect.arrayContaining(GIT));
      expect(tools).toContain("run_terminal_command");
      expect(system).toContain(GIT_TOOLS_INSTRUCTION);
    }
  });

  it("Plan mode carries them too, without the terminal", async () => {
    const { tools, system } = await request("plan", "what changed?");
    expect(tools).toEqual(expect.arrayContaining(GIT));
    expect(tools).not.toContain("run_terminal_command");
    expect(system).toContain(GIT_TOOLS_INSTRUCTION);
  });

  it("Chat mode carries the Git tools and nothing else", async () => {
    const { tools, system } = await request("chat", COMMON_REQUESTS[0]);
    expect([...tools].sort()).toEqual(GIT);
    expect(system).toContain(GIT_TOOLS_INSTRUCTION);
  });

  it("Chat mode offers nothing to a model without tool calling", async () => {
    const { tools, system } = await request("chat", COMMON_REQUESTS[0], {
      ...localModel,
      capabilities: { tools: false },
    });
    expect(tools).toEqual([]);
    expect(system).not.toContain("git_log");
  });

  it("respects a disabled tool", () => {
    const { store } = setup("agent", "x");
    const state = store.getState() as RootState;
    const without = selectActiveTools({
      ...state,
      ui: { ...state.ui, toolSettings: { git_log: "disabled" } },
    });
    expect(without.map((t) => t.function.name)).not.toContain("git_log");
  });
});

async function modelCalls(
  mode: "chat" | "agent",
  text: string,
  name: string,
  args: object,
) {
  const { store, messenger } = setup(mode, text);
  const spy = vi.spyOn(messenger, "request");
  messenger.responses["tools/evaluatePolicy"] = {
    policy: "allowedWithPermission",
  };
  messenger.responses["tools/call"] = {
    contextItems: [{ name: "x", description: "x", content: "x" }],
    errorMessage: undefined,
  };
  let step = 0;
  messenger.llmStreamChat = vi.fn().mockImplementation(async function* () {
    if (step++ === 0) {
      yield [
        {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "call-1",
              type: "function",
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
      ];
    } else {
      yield [{ role: "assistant", content: "done" }];
    }
  });
  await store.dispatch(streamNormalInput({}) as any);
  const toolCall = (store.getState() as RootState).session.history.flatMap(
    (h) => h.toolCallStates ?? [],
  )[0];
  return {
    toolCall,
    executed: spy.mock.calls.filter((c) => c[0] === "tools/call").length,
  };
}

describe("Git inspection sent to the terminal", () => {
  const command =
    "cd focal-api 2>/dev/null || cd .\ngit log --oneline -20\ngit branch --show-current";

  it("is answered with the native calls instead of an approval prompt", async () => {
    const { toolCall, executed } = await modelCalls(
      "agent",
      COMMON_REQUESTS[0],
      "run_terminal_command",
      { command },
    );
    expect(toolCall.status).toBe("errored");
    expect(toolCall.output?.[0].content).toContain('git_log {"limit":20');
    expect(toolCall.output?.[0].content).toContain("git_branches");
    expect(executed).toBe(0);
  });

  it("is left alone when the user asked for the command", async () => {
    const { toolCall } = await modelCalls(
      "agent",
      "run git log in the terminal",
      "run_terminal_command",
      { command },
    );
    expect(toolCall.status).toBe("generated"); // waiting for approval, as before
  });

  it("other commands are left alone", async () => {
    const { toolCall } = await modelCalls(
      "agent",
      "install it",
      "run_terminal_command",
      { command: "npm install" },
    );
    expect(toolCall.status).toBe("generated");
  });

  it("Chat mode does not run a tool it did not offer", async () => {
    const { toolCall, executed } = await modelCalls(
      "chat",
      "clean up",
      "run_terminal_command",
      { command: "rm -rf dist" },
    );
    expect(toolCall.status).toBe("errored");
    expect(toolCall.output?.[0].content).toContain(
      "not available in Chat mode",
    );
    expect(executed).toBe(0);
  });
});
