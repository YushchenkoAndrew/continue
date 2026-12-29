/**
 * Which tool a real local model picks. Skipped unless LLAMA_URL is set, so CI needs no server:
 *
 *   LLAMA_URL=http://localhost:11434/v1 LLAMA_MODEL=qwen3.5:9b \
 *     npx vitest run tools/gitToolSelection.live.vitest.ts
 */
import { describe, expect, it } from "vitest";

import {
  DEFAULT_AGENT_SYSTEM_MESSAGE,
  GIT_TOOLS_INSTRUCTION,
} from "../llm/defaultSystemMessages";

import { getBaseToolDefinitions } from ".";
import { GIT_TOOL_NAMES } from "./builtIn";

const URL_ = process.env.LLAMA_URL;
const MODEL = process.env.LLAMA_MODEL ?? "qwen3.5:9b";

const REQUESTS: [string, string[]][] = [
  [
    "Show me the last 20 commits and the current branch.",
    ["git_log", "git_branches", "git_status"],
  ],
  ["What changed recently?", ["git_log"]],
  ["What branch are we on?", ["git_status", "git_branches"]],
  [
    "What are my current changes?",
    ["git_status", "git_diff", "git_changed_files"],
  ],
  ["Who changed line 3 of src/main.ts?", ["git_blame"]],
  ["Show the history of src/main.ts.", ["git_file_history"]],
  ["Which commit added the retry logic?", ["git_search_commits"]],
];

describe.skipIf(!URL_)("live Git tool selection", () => {
  const tools = getBaseToolDefinitions().map((t) => ({
    type: "function",
    function: t.function,
  }));

  it.each(REQUESTS)(
    "%s",
    async (request, expected) => {
      const response = await fetch(
        `${URL_!.replace(/\/$/, "")}/chat/completions`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: MODEL,
            temperature: 0,
            messages: [
              {
                role: "system",
                content: `${DEFAULT_AGENT_SYSTEM_MESSAGE}\n\n${GIT_TOOLS_INSTRUCTION}`,
              },
              { role: "user", content: request },
            ],
            tools,
          }),
        },
      );
      expect(response.ok).toBe(true);
      const message = ((await response.json()) as any).choices[0].message;
      const picked: string[] = (message.tool_calls ?? []).map(
        (c: any) => c.function.name,
      );
      console.log(`${request} -> ${picked.join(", ") || message.content}`);
      expect(picked.length).toBeGreaterThan(0);
      expect(GIT_TOOL_NAMES.has(picked[0])).toBe(true);
      expect(expected).toContain(picked[0]);
    },
    180_000,
  );
});
