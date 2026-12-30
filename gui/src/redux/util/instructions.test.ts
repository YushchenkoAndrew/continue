import * as fs from "node:fs";
import { afterAll, beforeEach, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "instr-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import type { RuleWithSource } from "core";
import { getBaseToolDefinitions } from "core/tools";
import { SystemMessageToolCodeblocksFramework } from "core/tools/systemMessageTools/toolCodeblocks";
import { addSystemMessageToolsToSystemMessage } from "core/tools/systemMessageTools/buildToolsSystemMessage";
import { createReplay } from "../../util/test/replayHarness";
import { HOTFIX_RULES } from "../../util/test/hotfixProject";
import { SCENARIOS, standIn } from "../../util/test/scenarios";
import type { WireBody } from "../../util/test/wireModel";
import { getBaseSystemMessage } from "./getBaseSystemMessage";

/** Whole requests, as they leave: nothing in them may tell the model two things. */

const { repo, git, world, start, reset } = createReplay(tmp);
beforeEach(() => {
  vi.stubEnv("NODE_ENV", "replay");
  reset();
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** Two instructions that cannot both be followed. */
const CONTRADICTIONS: [name: string, one: RegExp, other: RegExp][] = [
  [
    "several calls per answer, and only one",
    /in one answer, as several tool calls/i,
    /cannot be called in parallel|only call one tool|one tool (?:call )?at a time/i,
  ],
  [
    "run the test you wrote, and only run tests when asked, without the exception",
    /A test you wrote or changed is the exception/i,
    /(?:run (?:the project's )?tests?\b[^.]*\. |tests?: ?)Use only when the user asked for it\./i,
  ],
  [
    "write a test, and find tests only when asked",
    /call run_tests for it/i,
    /Locate tests[^.]*\. Use only when the user asked/i,
  ],
  [
    "make the change now, and find something out first",
    /Decide now, one of two/i,
    /\bNext: (?:read|find|look|search)/i,
  ],
  [
    "use no tools, and call one",
    /no tools are available for this answer/i,
    /\bNext: call \w+_\w+/i,
  ],
];

const contradictionsIn = (text: string) =>
  CONTRADICTIONS.filter(([, a, b]) => a.test(text) && b.test(text)).map(
    ([name]) => name,
  );
/** What is written for the model: not what files, tools and the user say. */
const written = (b: WireBody) =>
  [
    b.messages[0].content,
    ...(b.tools ?? []).map(
      (t) => `${t.function.name}: ${t.function.description}`,
    ),
    b.messages.at(-1)!.content,
  ].join("\n");
const sentences = (text: string) =>
  text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replace(/^[\s\-*#]+/, "").trim())
    .filter((s) => s.length > 60);

it("the check itself notices a pair", () => {
  expect(
    contradictionsIn(
      "Ask in one answer, as several tool calls. This tool CANNOT be called in parallel with any other tools",
    ),
  ).toEqual(["several calls per answer, and only one"]);
});

it.each(["requests", "hotfix", "orders", "wide"] as const)(
  "no request of a whole task has two instructions against each other: %s",
  async (name) => {
    const scenario = SCENARIOS[name];
    scenario.write(repo, git);
    world.contextLength = 65_536;
    world.start = true;
    world.testResult = "Tests: 1 passed, 1 total";
    world.rules = [
      {
        name: "r",
        source: "rules-block",
        rule: HOTFIX_RULES,
      } as RuleWithSource,
    ];
    const one = start(`all-${name}`);
    await one.say(scenario.text, standIn(name).next);
    expect(one.bodies.length).toBeGreaterThan(3);
    for (const [n, b] of one.bodies.entries())
      expect(contradictionsIn(written(b)), `request ${n}`).toEqual([]);
  },
  120_000,
);

it("nothing is said twice: neither in the first request nor between messages and tools", async () => {
  const one = start("twice");
  await one.say("Fix src/requests/requests.service.ts", ["Hm."]);
  const all = sentences(written(one.bodies[0]));
  const twice = all.filter((s, i) => all.indexOf(s) !== i);
  // the same rule for each of the tools it is about
  expect(new Set(twice)).toEqual(
    new Set([
      "At most one edit of a file per answer; other calls may stand next to it.",
    ]),
  );
});

it("with tools that are written into the text there is one call per answer, and only that is said", () => {
  const tools = getBaseToolDefinitions();
  const base = getBaseSystemMessage("agent", {} as any, tools);
  expect(base).toContain("as several tool calls");
  const text = addSystemMessageToolsToSystemMessage(
    new SystemMessageToolCodeblocksFramework(),
    base,
    tools,
  );
  expect(text).toContain("ONE tool at a time");
  expect(contradictionsIn(text)).toEqual([]);
});
