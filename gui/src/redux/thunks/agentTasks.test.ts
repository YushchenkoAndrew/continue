import dns from "node:dns/promises";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "agent-task-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import { DatabaseManager } from "core/database/manager";
import { walkDirCache } from "core/indexing/walkDir";
import { forgetIndexes } from "core/tools/projectIndex/projectIndex";
import { perf } from "core/util/perfTrace";
import { planOf } from "../../util/executionPlan";
import {
  AGENT_REQUESTS as ASK,
  type AgentScenario,
  docsWeb,
  RIGHT,
  SCRIPT,
  writeAgentProject,
} from "../../util/test/agentScenarios";
import { measure } from "../../util/test/measure";
import { createReplay } from "../../util/test/replayHarness";
import { callToolById } from "./callToolById";

/**
 * Phase 9, scenarios A to G: whole tasks with written model steps and everything else real (tools,
 * edits, a test runner, a database, approvals, compaction, tasks on disk). What is right is judged by
 * the files, the calls and the answer (agentScenarios.ts). With
 *
 *   BENCH=out.jsonl TRIALS=5 npx vitest run src/redux/thunks/agentTasks.test.ts
 *
 * each runs that often, the first time cold, and what it cost is written down. The script takes the same
 * steps each time, so this measures the extension; what a model does is in agentTasks.live.test.ts.
 */
const { repo, git, world, start, restart, reset, ide } = createReplay(tmp);
const m = DatabaseManager.getInstance();
const TRIALS = Number(process.env.TRIALS ?? 1);
const NODE_MODULES = path.resolve("node_modules");

beforeEach(async () => {
  vi.stubEnv("NODE_ENV", "replay");
  vi.spyOn(dns, "lookup").mockResolvedValue([
    { address: "93.184.216.34", family: 4 },
  ] as any);
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

type Session = ReturnType<typeof start>;
const calls = (s: Session) =>
  s.session().history.flatMap((h) => h.toolCallStates ?? []);
const seen = (sessions: Session[]) => ({
  repo,
  answer: sessions
    .flatMap((s) => s.session().history)
    .filter((h) => h.message.role === "assistant")
    .map((h) => String(h.message.content ?? ""))
    .join("\n"),
  used: sessions.flatMap(calls).flatMap((c) =>
    c.status === "done"
      ? [
          {
            tool: c.toolCall.function.name,
            args: c.parsedArgs,
            text: (c.output ?? []).map((o) => o.content).join("\n"),
          },
        ]
      : [],
  ),
  changed: execFileSync("git", ["status", "--porcelain", "-uall"], {
    cwd: repo,
  })
    .toString()
    .split("\n")
    .filter(Boolean)
    .map((l) => l.slice(3)),
});

it.each(Object.keys(SCRIPT) as AgentScenario[])(
  "%s",
  async (name) => {
    for (let trial = 0; trial < TRIALS; trial++) {
      for (const d of await m.list(ide)) await m.remove(ide, d.id);
      reset();
      if (trial === 0) forgetIndexes();
      walkDirCache.invalidate();
      await writeAgentProject(repo, NODE_MODULES);
      git("add", "-A");
      git("commit", "-q", "-m", "feat: a shop");
      world.realTests = true;
      world.fetch = docsWeb as any;
      // so small that the long one loses its old results on the way
      if (name === "G") world.contextLength = 16384;
      perf.reset();
      const began = performance.now();
      const sessions: Session[] = [];
      for (const [i, steps] of SCRIPT[name].entries()) {
        if (i > 0) restart(sessions[0].session().id);
        const s = start(i === 0 ? "one" : "two");
        sessions.push(s);
        await s.say(i === 0 ? ASK[name] : ASK.G2, steps);
        const c = calls(s).at(-1);
        const plan = c?.status === "generated" ? planOf(c) : undefined;
        if (c && plan) {
          await s.store.dispatch(
            callToolById({ toolCallId: c.toolCallId, planId: plan.id }) as any,
          );
          await vi.waitFor(
            () => expect(s.session().isStreaming).toBe(false),
            20_000,
          );
        }
      }
      const ms = performance.now() - began;
      const what = seen(sessions);
      if (process.env.SHOW)
        console.log(
          name,
          JSON.stringify(
            sessions.flatMap(calls).map((c) => [
              c.toolCall.function.name,
              c.status,
              (c.output ?? [])
                .map((o) => o.content)
                .join("\n")
                .slice(0, 700),
            ]),
            null,
            1,
          ),
          what.changed,
        );
      const right = RIGHT[name](what);
      for (const [k, ok] of Object.entries(right))
        expect(
          ok,
          `${name}: ${k}\n${what.answer.slice(-600)}\nchanged ${what.changed.join(", ")}`,
        ).toBe(true);
      const all = sessions.flatMap(calls);
      expect(
        all
          .filter((c) => c.status !== "done")
          .map((c) => [
            c.toolCall.function.name,
            c.status,
            c.output?.[0]?.content.slice(0, 300),
          ]),
      ).toEqual([]);
      const cost = measure(
        sessions.flatMap((s) => s.bodies),
        world.executed,
        () => 1e9,
      );
      // old results went, and nothing was looked up a second time for it
      if (name === "G") {
        expect(cost.changedPrefixes).toBeGreaterThan(0);
        expect(cost.repeatedCalls).toBe(0);
      }
      if (process.env.BENCH) {
        const traces = perf.all();
        const sum = (f: (t: (typeof traces)[number]) => number | undefined) =>
          Math.round(traces.reduce((n, t) => n + (f(t) ?? 0), 0));
        fs.appendFileSync(
          process.env.BENCH,
          `${JSON.stringify({
            scenario: name,
            trial,
            ms: Math.round(ms),
            toolMs: sum((t) => t.walls.tool),
            prepareMs:
              sum((t) => t.stages.preprocess?.ms) +
              sum((t) => t.stages.prep?.ms) +
              sum((t) => t.stages.compile?.ms),
            compactions: world.compactions.length,
            ...cost,
          })}\n`,
        );
      }
    }
  },
  120_000 * TRIALS,
);
