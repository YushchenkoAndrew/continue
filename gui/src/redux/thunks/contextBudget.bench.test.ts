import type { RuleWithSource } from "core";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeEach, describe, it, vi } from "vitest";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "budget-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import { completion } from "core/util/taskLedger";
import { HOTFIX_RULES } from "../../util/test/hotfixProject";
import { keepBodies, measure } from "../../util/test/measure";
import { createReplay } from "../../util/test/replayHarness";
import { SCENARIOS, standIn } from "../../util/test/scenarios";

/**
 * What each stage of the context budget changes, on the same two tasks with the same stand-in:
 *
 *   BENCH=results.jsonl npx vitest run src/redux/thunks/contextBudget.bench.test.ts
 *
 * CONTEXTS=16384,32768,65536 runs them with these sizes of context (32768).
 * VARIANTS={"name": {…contextBudget…}} chooses what is compared, REPEAT how often (5), BODIES a
 * folder that gets the requests, for sending them to a real server afterwards.
 */
const OUT = process.env.BENCH;
const CONTEXTS = (process.env.CONTEXTS ?? "32768").split(",").map(Number);
const REPEAT = Number(process.env.REPEAT ?? 5);
const VARIANTS: Record<string, Record<string, unknown> | undefined> =
  JSON.parse(process.env.VARIANTS ?? '{"default":{}}');

const { repo, git, world, start, reset } = createReplay(tmp);
beforeEach(() => {
  vi.stubEnv("NODE_ENV", "replay"); // lifts the limit of 25 steps that tests have
  reset();
  world.rules = [
    {
      name: "House rules",
      source: "rules-block",
      rule: Array.from(
        { length: 60 },
        (_, i) => `- Rule ${i}: keep the style of the surrounding code (${i}).`,
      ).join("\n"),
    } as RuleWithSource,
  ];
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const lines = (file: string) => {
  const p = path.join(repo, file);
  return fs.existsSync(p) ? fs.readFileSync(p, "utf8").split("\n").length : 0;
};

describe.skipIf(!OUT)("stages of the context budget", () => {
  for (const [variant, budget, context] of CONTEXTS.flatMap((c) =>
    Object.entries(VARIANTS).map(([v, b]) => [v, b, c] as const),
  ))
    for (const name of Object.keys(SCENARIOS) as (keyof typeof SCENARIOS)[])
      for (let run = 0; run < REPEAT; run++)
        it(`${variant}, ${name}, ${context}, ${run}`, async () => {
          const scenario = SCENARIOS[name];
          scenario.write(repo, git);
          world.budget = budget;
          world.contextLength = context;
          if (name === "hotfix")
            world.rules = [
              { ...world.rules[0], rule: HOTFIX_RULES } as RuleWithSource,
            ];
          world.testResult = "Tests: 1 passed, 1 total";
          // a model that thinks: that stays in the request for the turn, too
          world.thinking = (step) =>
            Array.from(
              { length: 14 },
              (_, i) =>
                `Step ${step}, thought ${i}: what do the files say about this, and what follows for the change?`,
            ).join(" ");
          const model = standIn(name);
          const one = start("one");
          const t = performance.now();
          await one.say(scenario.text, model.next);
          const ms = performance.now() - t;
          const m = one.ledger().metrics;
          const result = {
            variant,
            context,
            scenario: name,
            ...measure(one.bodies, world.executed, lines),
            answered: m.reused + m.prevented,
            shortened: m.condensed,
            compactions: m.compactions,
            wentBack: model.lost.length,
            testWritten: fs.existsSync(path.join(repo, scenario.test)),
            testRan: world.executed.some(([n]) => n === "run_tests"),
            refused: m.prevented,
            calls: world.executed.length,
            status: one.ledger().status,
            open: completion(one.ledger()).open,
            ms: Math.round(ms),
          };
          fs.appendFileSync(OUT!, `${JSON.stringify(result)}\n`);
          if (run === 0)
            keepBodies(`${variant}-${name}-${context}`, one.bodies);
        }, 240_000);
});
