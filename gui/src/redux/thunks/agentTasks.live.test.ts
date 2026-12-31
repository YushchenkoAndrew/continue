/**
 * Scenarios A to G of Phase 9 with the real local model: whether it finds the tools, gives them the
 * right arguments, uses what comes back, does not repeat itself, and is done in the end. Skipped normally:
 *
 *   LIVE=1 npx vitest run src/redux/thunks/agentTasks.live.test.ts
 *   LIVE=1 TRIALS=3 …      each of them three times; the first is cold, the others are warm
 *   LIVE=1 WEB=1 …         scenario E with the real web instead of two written pages
 *   LIVE=1 OUT=x.jsonl …   a line of numbers for each run, to compare two versions
 *   LIVE=1 … -t "B:"       only one of them
 *
 * It uses the Qwen4 entry of ~/.continue/config.yaml with its context and its settings, changes nothing
 * there or on the server, and refuses to run with another model (see liveModel.ts). Project and
 * database are made for the test, in a temporary folder.
 */
import { execFileSync } from "node:child_process";
import dns from "node:dns/promises";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "agent-live-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import { DatabaseManager } from "core/database/manager";
import { walkDirCache } from "core/indexing/walkDir";
import { forgetIndexes } from "core/tools/projectIndex/projectIndex";
import { quantile } from "core/util/diagnostics";
import { modelMs, perf } from "core/util/perfTrace";
import { planOf } from "../../util/executionPlan";
import {
  AGENT_REQUESTS as ASK,
  type AgentScenario,
  docsWeb,
  RIGHT,
  writeAgentProject,
} from "../../util/test/agentScenarios";
import { live, LiveModel, liveModel } from "../../util/test/liveModel";
import { createReplay, type ModelStream } from "../../util/test/replayHarness";
import { callToolById } from "./callToolById";
import { cancelStream } from "./cancelStream";

const MINUTES = 60_000;
const TRIALS = Number(process.env.TRIALS ?? 1);
const HEAD = [
  "scenario",
  "run",
  "correct",
  "requests",
  "calls",
  "the same again",
  "failed or refused",
  "seconds",
  "model",
  "tools",
  "first token, median",
  "prompt tokens",
  "of them cached",
  "shortened",
  "wrong in",
];
const rows: string[][] = [];

describe.skipIf(!live)("the work of an agent, with the local model", () => {
  const { repo, git, world, start, restart, reset, ide } = createReplay(tmp);
  const m = DatabaseManager.getInstance();
  let model: LiveModel;
  let requests = 0;
  const ask: ModelStream = (...a) => {
    requests++;
    return model.stream(...a);
  };
  beforeAll(async () => {
    model = await liveModel();
    console.log(
      `[live] model: ${model.label}, context ${model.contextLength ?? "not in the config"}`,
    );
  });
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "replay");
    if (!process.env.WEB)
      vi.spyOn(dns, "lookup").mockResolvedValue([
        { address: "93.184.216.34", family: 4 },
      ] as any);
  });
  afterAll(() => {
    console.log(
      `[live] ${model?.label ?? "no model"}, context ${model?.contextLength ?? "?"}\n| ${HEAD.join(" | ")} |\n|${HEAD.map(() => " --- ").join("|")}|\n${rows.map((r) => `| ${r.join(" | ")} |`).join("\n")}`,
    );
    fs.rmSync(repo, { recursive: true, force: true });
  });

  type Session = ReturnType<typeof start>;
  const calls = (s: Session) =>
    s.session().history.flatMap((h) => h.toolCallStates ?? []);
  const changed = () =>
    execFileSync("git", ["status", "--porcelain", "-uall"], { cwd: repo })
      .toString()
      .split("\n")
      .filter(Boolean)
      .map((l) => l.slice(3));

  async function project(cold: boolean) {
    for (const d of await m.list(ide)) await m.remove(ide, d.id);
    reset();
    if (cold) forgetIndexes();
    walkDirCache.invalidate();
    await writeAgentProject(repo, path.resolve("node_modules"));
    git("add", "-A");
    git("commit", "-q", "-m", "feat: a shop");
    world.realTests = true;
    world.fetch = process.env.WEB ? fetch : (docsWeb as any);
    world.takesNote = model.takesNote;
    world.contextLength = model.contextLength ?? 32768;
    perf.reset();
    requests = 0;
  }
  /** The user looks at the card and says yes to a connection; everything else is allowed or refused already. */
  async function approve(s: Session) {
    for (let i = 0; i < 4; i++) {
      const c = calls(s).at(-1);
      const plan = c?.status === "generated" ? planOf(c) : undefined;
      if (!c || plan?.kind !== "connection") return;
      await s.store.dispatch(
        callToolById({ toolCallId: c.toolCallId, planId: plan.id }) as any,
      );
      await vi.waitFor(() => expect(s.session().isStreaming).toBe(false), {
        timeout: 20 * MINUTES,
        interval: 500,
      });
    }
  }

  const titles: Record<AgentScenario, string> = {
    A: "explain a part of the project",
    B: "a feature in several files, with tests",
    C: "a database and its models",
    D: "numbers from a database",
    E: "research against the code",
    F: "a failing test",
    G: "a long task, closed in between and taken up again",
  };
  it.each(
    (Object.keys(titles) as AgentScenario[]).flatMap((k) =>
      Array.from({ length: TRIALS }, (_, t) => [k, titles[k], t] as const),
    ),
  )(
    "%s: %s, run %i",
    async (name, _, trial) => {
      await project(trial === 0);
      const began = performance.now();
      const sessions = [start("one")];
      if (name !== "G") await sessions[0].ask(ASK[name], ask);
      else {
        // the window is closed after a while: the task goes on in a new conversation
        const first = sessions[0];
        const asked = first.ask(ASK.G, ask);
        await vi.waitFor(
          () => {
            const over =
              !first.session().isStreaming && calls(first).length > 0;
            const edits = world.executed.filter(([t]) => t === "edit").length;
            expect(over || edits >= 3).toBe(true);
          },
          { timeout: 30 * MINUTES, interval: 500 },
        );
        await first.store.dispatch(cancelStream() as any);
        await asked.catch(() => {});
        restart("one");
        sessions.push(start("two"));
        await sessions[1].ask(ASK.G2, ask);
      }
      await approve(sessions.at(-1)!);
      const ms = performance.now() - began;

      const all = sessions.flatMap(calls);
      const answer = sessions
        .flatMap((s) => s.session().history)
        .filter((h) => h.message.role === "assistant")
        .map((h) => String(h.message.content ?? ""))
        .join("\n");
      const right = RIGHT[name]({
        repo,
        answer,
        changed: changed(),
        used: all
          .filter((c) => c.status === "done")
          .map((c) => ({
            tool: c.toolCall.function.name,
            args: c.parsedArgs,
            text: (c.output ?? []).map((o) => o.content).join("\n"),
          })),
      });
      const wrong = Object.entries(right).flatMap(([k, ok]) => (ok ? [] : [k]));
      const traces = perf.all();
      const sum = (l: number[]) => l.reduce((a, b) => a + b, 0);
      const again = all
        .map((c) => JSON.stringify(c.toolCall.function))
        .filter((x, i, l) => l.indexOf(x) < i && !/"name":"run_/.test(x));
      const metrics = sessions.map((s) => s.ledger()?.metrics);
      const tokens = (k: "promptTokens" | "cachedTokens") =>
        sum(metrics.map((x) => x?.[k] ?? 0)) || undefined;
      const numbers = {
        model: model.label,
        context: world.contextLength,
        scenario: name,
        run: trial === 0 ? "cold" : "warm",
        correct: wrong.length === 0,
        wrong,
        requests,
        calls: all.length,
        executed: world.executed.length,
        repeated: again.length,
        errored: all.filter((c) => c.status === "errored").length,
        ms: Math.round(ms),
        modelMs: Math.round(sum(traces.map(modelMs))),
        toolMs: Math.round(sum(traces.map((t) => t.walls.tool ?? 0))),
        firstToken: quantile(
          traces.flatMap((t) =>
            t.stages.ttft ? [t.stages.ttft.ms / t.stages.ttft.n] : [],
          ),
          0.5,
        ),
        promptTokens: tokens("promptTokens"),
        cachedTokens: tokens("cachedTokens"),
        compactions: world.compactions.length,
        tools: [...new Set(all.map((c) => c.toolCall.function.name))],
      };
      const s = (n: number | undefined) =>
        n === undefined ? "–" : (n / 1000).toFixed(1);
      rows.push(
        [
          name,
          numbers.run,
          numbers.correct ? "yes" : "NO",
          numbers.requests,
          numbers.calls,
          numbers.repeated,
          numbers.errored,
          s(ms),
          s(numbers.modelMs),
          s(numbers.toolMs),
          s(numbers.firstToken),
          numbers.promptTokens ?? "–",
          numbers.cachedTokens ?? "–",
          numbers.compactions,
          wrong.join(", ") || "–",
        ].map(String),
      );
      if (process.env.OUT)
        fs.appendFileSync(process.env.OUT, `${JSON.stringify(numbers)}\n`);
      console.log(
        `[live] ${name}, ${numbers.run}\n${all.map((c) => `  ${c.toolCall.function.name} ${c.toolCall.function.arguments.slice(0, 200)} → ${c.status}`).join("\n")}\n  ${answer.slice(-900)}`,
      );
      expect(wrong, answer.slice(-2000)).toEqual([]);
    },
    60 * MINUTES,
  );

  it(
    "Stop: nothing more is asked, run or written after it",
    async () => {
      await project(false);
      const s = start("one");
      const asked = s.ask(ASK.G, ask);
      await vi.waitFor(() => expect(world.executed.length).toBeGreaterThan(0), {
        timeout: 20 * MINUTES,
        interval: 20,
      });
      const from = performance.now();
      await s.store.dispatch(cancelStream() as any);
      await asked.catch(() => {});
      const took = performance.now() - from;
      const then = [requests, world.executed.length, changed().join()];
      await new Promise((r) => setTimeout(r, 5000));
      console.log(`[live] stopped after ${Math.round(took)} ms`);
      expect([requests, world.executed.length, changed().join()]).toEqual(then);
      expect(s.session().isStreaming).toBe(false);
    },
    30 * MINUTES,
  );
});
