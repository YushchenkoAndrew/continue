/**
 * The same tasks with a real local model, for the numbers a script cannot give: how often it
 * repeats itself, how soon it changes something, whether it finishes and verifies. Skipped unless
 * LLAMA_URL is set, so the normal test run needs no server:
 *
 *   LLAMA_URL=http://localhost:11434/v1 LLAMA_MODEL=qwen3.5:9b \
 *     npx vitest run src/redux/thunks/taskReplay.live.test.ts
 */
import { toChatMessage } from "core/llm/openaiTypeConverters";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "live-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import {
  createReplay,
  ModelStream,
  REQUEST,
  SERVICE,
} from "../../util/test/replayHarness";

const apiBase = process.env.LLAMA_URL;
const modelName = process.env.LLAMA_MODEL ?? "qwen3.5:9b";
const MINUTES = 60_000;

describe.skipIf(!apiBase)(`tasks with ${modelName}`, () => {
  const { repo, world, start, restart, reset } = createReplay(tmp);
  beforeEach(reset);
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // plain requests: the OpenAI client refuses to run in the GUI's browser-like test environment
  const stream: ModelStream = async function* (messages, tools) {
    const response = await fetch(
      `${apiBase!.replace(/\/$/, "")}/chat/completions`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: modelName,
          temperature: 0,
          messages: messages.map((m) => toChatMessage(m, { model: modelName })),
          tools: tools.map((t) => ({ type: "function", function: t.function })),
        }),
      },
    );
    if (!response.ok)
      throw new Error(`${response.status}: ${await response.text()}`);
    const { message } = ((await response.json()) as any).choices[0];
    yield [
      {
        role: "assistant",
        content: message.content ?? "",
        ...(message.tool_calls?.length
          ? {
              toolCalls: message.tool_calls.map((c: any) => ({
                id: c.id,
                type: "function",
                function: c.function,
              })),
            }
          : {}),
      },
    ];
  };

  function report(name: string, session: ReturnType<typeof start>) {
    const t = session.ledger();
    const m = t.metrics;
    const firstEdit = world.executed.findIndex(([n]) =>
      /edit|create|insert|replace|patch/.test(n),
    );
    console.log(
      `[live] ${name}: ${t.status}; ${m.toolCalls} calls, ${m.unique} different, ` +
        `${m.reused} reused, ${m.prevented} refused, ${m.loops} loops; ` +
        `calls before the first edit: ${firstEdit < 0 ? "no edit" : firstEdit}; ` +
        `verified: ${t.verifications.length > 0}\n  ${world.executed.map(([n]) => n).join(" > ")}`,
    );
    return t;
  }

  it(
    "creates a test from a bug description",
    async () => {
      const one = start("one");
      await one.ask(REQUEST, stream);
      const t = report("test from a bug", one);
      expect(t.changes.some((c) => c.state === "applied")).toBe(true);
    },
    15 * MINUTES,
  );

  it(
    "explains a code path without changing it",
    async () => {
      const one = start("one");
      await one.ask(
        "How does the requests service build the details response?",
        stream,
      );
      const t = report("explain", one);
      expect(t.changes).toEqual([]);
    },
    10 * MINUTES,
  );

  it(
    "takes an interrupted task up again in another conversation",
    async () => {
      const one = start("one");
      await one.say(REQUEST, [
        [["read_file", { filepath: SERVICE }]],
        "stopped",
        "stopped",
        "stopped",
      ]);
      const id = one.ledger().id;
      restart("one");
      world.executed = [];
      const two = start("two");
      await two.ask("continue", stream);
      const t = report("resumed", two);
      expect(t.id).toBe(id);
      expect(t.changes.some((c) => c.state === "applied")).toBe(true);
      expect(fs.existsSync(path.join(repo, SERVICE))).toBe(true);
    },
    15 * MINUTES,
  );

  /** The tests pass once the service no longer turns the id into text. */
  const fixed = () =>
    !fs.readFileSync(path.join(repo, SERVICE), "utf8").includes("String(");
  const tested = () =>
    fixed() ? "Tests: 1 passed, 1 total" : "Tests: 1 failed, 1 total";

  it(
    "finds and fixes a small bug",
    async () => {
      world.testResult = tested;
      const one = start("one");
      await one.ask(
        "GET /requests/:id/details returns the id as a string, it has to be a number. Find the bug, fix it and run the tests.",
        stream,
      );
      const t = report("bug fix", one);
      expect(fixed()).toBe(true);
      expect(t.changes.some((c) => c.found?.onDisk)).toBe(true);
    },
    15 * MINUTES,
  );

  it(
    "understands a code path, then modifies it",
    async () => {
      world.testResult = tested;
      const one = start("one");
      await one.ask(
        "How does the requests service build the details response?",
        stream,
      );
      expect(one.ledger().changes).toEqual([]);
      await one.ask(
        "Now change it so that the id is returned as a number.",
        stream,
      );
      report("understand, then modify", one);
      expect(fixed()).toBe(true);
    },
    20 * MINUTES,
  );
});
