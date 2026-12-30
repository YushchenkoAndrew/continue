/**
 * Real tasks with a real local model, for what a script cannot show: how often it repeats itself,
 * how soon it changes something, whether it finishes, verifies and is right. Everything but the
 * editor and the test runner is the extension's own code. Skipped in the normal test run:
 *
 *   LIVE=1 npx vitest run src/redux/thunks/taskReplay.live.test.ts
 *
 * It uses the Qwen4 entry of ~/.continue/config.yaml (the one with "Think") and refuses to run with another model; see
 * liveModel.ts for the switches. The table at the end is what to compare between versions.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  afterAll,
  afterEach,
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
      require("node:path").join(require("node:os").tmpdir(), "live-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import { CustomToolManager } from "core/tools/custom/manager";
import { buildSandboxForTests, diskIde } from "core/tools/custom/testing";
import { HOTFIX, HOTFIX_RULES } from "../../util/test/hotfixProject";
import { cancelReasonReturned } from "../../util/test/largeProjects";
import { live, LiveModel, liveModel } from "../../util/test/liveModel";
import { SCENARIOS } from "../../util/test/scenarios";
import {
  createReplay,
  REQUEST,
  SERVICE,
  SPEC,
} from "../../util/test/replayHarness";
import {
  REQUEST_TEXT,
  writeRequestsProject,
} from "../../util/test/requestsProject";
import { taskReport } from "../../util/taskExecution";
import { cancelStream } from "./cancelStream";

const MINUTES = 60_000;
const rows: string[][] = [];

describe.skipIf(!live)("tasks with the local model", () => {
  const { repo, git, world, start, restart, reset } = createReplay(tmp);
  const manager = CustomToolManager.getInstance();
  let model: LiveModel;
  beforeAll(async () => {
    model = await liveModel();
    console.log(`[live] model: ${model.label}`);
  });
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "replay"); // lifts the limit of 25 steps that tests have
    reset();
    world.takesNote = model.takesNote;
    world.budget = process.env.BUDGET
      ? JSON.parse(process.env.BUDGET)
      : undefined;
  });
  afterEach(() => manager.dispose());
  afterAll(() => {
    const head = [
      "scenario",
      "result",
      "correct",
      "calls",
      "different",
      "reused",
      "refused",
      "loops",
      "shortened",
      "summarised",
      "files read",
      "to edit",
      "to verify",
      "seconds",
      "prompt tokens",
      "of them cached",
    ];
    console.log(
      `[live] ${model?.label ?? "no model"}\n| ${head.join(" | ")} |\n|${head.map(() => " --- ").join("|")}|\n${rows.map((r) => `| ${r.join(" | ")} |`).join("\n")}`,
    );
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  type Session = ReturnType<typeof start>;
  const used = (name: string) => world.executed.some(([n]) => n === name);
  const answer = (s: Session) =>
    String(s.session().history.at(-1)?.message.content ?? "");

  /** Runs one scenario and records it, whether it was right or not. */
  function scenario(
    name: string,
    minutes: number,
    play: () => Promise<{ session: Session; correct: boolean }>,
  ) {
    it(
      name,
      async () => {
        const started = Date.now();
        world.contextLength = model.contextLength ?? 32768;
        const { session, correct } = await play();
        const t = session.ledger();
        const m = t.metrics;
        const files = new Set(
          world.executed
            .filter(([n]) => /^read_|file_outline/.test(n))
            .map(([, a]) => String((a as any).filepath)),
        );
        rows.push(
          [
            name,
            t.status,
            correct ? "yes" : "NO",
            m.toolCalls,
            m.unique,
            m.reused,
            m.prevented,
            m.loops,
            m.condensed,
            m.compactions,
            files.size,
            m.callsToEdit ?? "-",
            m.callsToVerify ?? "-",
            Math.round((Date.now() - started) / 1000),
            m.promptTokens || "-",
            m.cachedTokens || "-",
          ].map(String),
        );
        console.log(
          `[live] ${name}: ${world.executed.map(([n]) => n).join(" > ")}\n  ${answer(session).slice(0, 400)}`,
        );
        expect(correct, answer(session)).toBe(true);
      },
      minutes * MINUTES,
    );
  }

  const newTests = () =>
    fs
      .readdirSync(path.join(repo, path.dirname(SPEC)))
      .filter((f) => f !== path.basename(SPEC));
  scenario("create an e2e test from a bug", 15, async () => {
    const one = start("one");
    await one.ask(REQUEST, model.stream);
    return {
      session: one,
      correct: newTests().length > 0 && used("run_tests"),
    };
  });

  // the task of the Phase 7.2 report, on a project with files as long as real ones
  scenario("the autotest for the hotfix", 30, async () => {
    writeRequestsProject(repo, git);
    const one = start("one");
    await one.ask(REQUEST_TEXT, model.stream);
    console.log(`[live] report\n${taskReport("one")}`);
    const seen = new Map<string, number>();
    for (const c of world.executed) {
      const k = JSON.stringify(c);
      seen.set(k, (seen.get(k) ?? 0) + 1);
    }
    console.log(
      `[live] executed more than once: ${
        [...seen]
          .filter(([, n]) => n > 1)
          .map(([k, n]) => `${n}x ${k.slice(0, 120)}`)
          .join("; ") || "nothing"
      }`,
    );
    return {
      session: one,
      correct:
        one
          .ledger()
          .changes.some((c) => c.files.some((f) => /spec|test/.test(f))) &&
        used("run_tests"),
    };
  });

  // the same with a spec of 447 lines and 168 lines with `output`; six files of 300 to 500 lines; and
  // the task of the Phase 7.3 report, with rules that take 3,000 tokens of every request
  for (const name of ["requests", "orders", "hotfix", "wide"] as const)
    scenario(`long files: ${name}`, 45, async () => {
      const { text, write } = SCENARIOS[name];
      write(repo, git);
      world.testResult = "Tests: 1 passed, 1 total";
      if (name === "hotfix" || name === "wide")
        world.rules = [
          {
            name: "NestJS Test Engineer",
            source: "rules-block",
            rule: HOTFIX_RULES,
          },
        ];
      const one = start("one");
      await one.ask(text, model.stream);
      console.log(`[live] report\n${taskReport("one")}`);
      const spec = path.join(repo, HOTFIX.spec);
      const right =
        name === "requests" ||
        // code made up for its size: what counts is that a test about the field is written at all
        (name === "wide" &&
          one
            .ledger()
            .changes.flatMap((c) => c.files)
            .filter((f) => fs.existsSync(path.join(repo, f)))
            .some((f) =>
              /output/.test(fs.readFileSync(path.join(repo, f), "utf8")),
            )) ||
        (name === "orders"
          ? await cancelReasonReturned(repo)
          : name === "hotfix" &&
            (/'contact'/.test(fs.readFileSync(spec, "utf8")) ||
              one
                .ledger()
                .changes.some((c) => !c.files.includes(HOTFIX.spec))));
      if (!right)
        console.log(
          `[live] what was changed\n${execFileSync("git", ["diff", "HEAD"], { cwd: repo, encoding: "utf8" }).slice(0, 6000)}`,
        );
      return {
        session: one,
        correct:
          one
            .ledger()
            .changes.some((c) => c.files.some((f) => /spec|test/.test(f))) &&
          used("run_tests") &&
          right,
      };
    });

  /** The tests pass once the service no longer turns the id into text. */
  const fixed = () =>
    !fs.readFileSync(path.join(repo, SERVICE), "utf8").includes("String(");
  const tested = () =>
    fixed() ? "Tests: 1 passed, 1 total" : "Tests: 1 failed, 1 total";
  scenario("find and fix a small bug", 15, async () => {
    world.testResult = tested;
    const one = start("one");
    await one.ask(
      "GET /requests/:id/details returns the id as a string, it has to be a number. Find the bug, fix it and run the tests.",
      model.stream,
    );
    return {
      session: one,
      correct: fixed() && one.ledger().verifications.some((v) => v.passed),
    };
  });

  scenario("find a function the parser misses", 10, async () => {
    fs.writeFileSync(
      path.join(repo, "src/report.ts"),
      `const draft = {{{ ;\n${"// notes\n".repeat(300)}function buildReport(rows) {\n  return rows.filter((r) => r.total > 0).slice(0, 7);\n}\n`,
    );
    const one = start("one");
    await one.ask(
      "What exactly does the function buildReport in src/report.ts return? Look it up by its symbol.",
      model.stream,
    );
    return {
      session: one,
      correct:
        /\b(7|seven)\b/i.test(answer(one)) &&
        /total/i.test(answer(one)) &&
        one.ledger().changes.length === 0,
    };
  });

  scenario("read the Git history", 10, async () => {
    const one = start("one");
    await one.ask(
      "Which commit added the requests service, who made it and which files did it touch?",
      model.stream,
    );
    return {
      session: one,
      correct:
        /request details/i.test(answer(one)) &&
        /\bAnn\b/.test(answer(one)) &&
        world.executed.some(([n]) => /^git_/.test(n)) &&
        !used("run_terminal_command"),
    };
  });

  scenario("resume after a restart", 20, async () => {
    const one = start("one");
    let steps = 0;
    // the model works on its own; it is cut off in the middle, then the extension is gone
    await one
      .ask(REQUEST, async function* (messages, options) {
        if (++steps > 3) {
          void one.store.dispatch(cancelStream(undefined) as any);
          return;
        }
        yield* model.stream(messages, options);
      })
      .catch(() => {});
    const { id, ops } = one.ledger();
    const known = new Set(ops.map((o) => o.key));
    restart("one");
    world.executed = [];
    const two = start("two");
    await two.ask("continue", model.stream);
    const again = two
      .ledger()
      .ops.filter((o) => known.has(o.key) && o.asked > 1);
    console.log(
      `[live] known before the restart: ${known.size}; asked for again: ${again.map((o) => o.summary).join("; ") || "nothing"}`,
    );
    return {
      session: two,
      correct: two.ledger().id === id && newTests().length > 0,
    };
  });

  scenario("call a tool the user wrote", 10, async () => {
    buildSandboxForTests(path.resolve("../core"), tmp);
    const dir = path.join(repo, ".continue/tools");
    fs.mkdirSync(dir, { recursive: true });
    for (const f of ["count_project_files.js", "convert_case.js"])
      fs.copyFileSync(
        path.resolve("../core/tools/custom/examples", f),
        path.join(dir, f),
      );
    await manager.setDirectories(diskIde(repo));
    await manager.refresh();
    for (const t of manager.list().tools)
      await manager.decide(t.path, true, t.permissions);
    world.customTools = manager.toolsFor([]);
    const one = start("one");
    await one.ask(
      "Convert the names getHTTPUrl and userID to snake case with the tool for that, and tell me the results.",
      model.stream,
    );
    return {
      session: one,
      correct: used("convert_case") && /get_http_url/.test(answer(one)),
    };
  });
});
