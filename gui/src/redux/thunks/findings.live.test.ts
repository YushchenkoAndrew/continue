/**
 * Phase 10 with the real local model: a review with 3, 6 and 10 findings, whether it is worked through
 * one at a time, whether a blocked one is passed and taken up again, and whether the work goes on after
 * the window was closed. Skipped normally:
 *
 *   LIVE=1 npx vitest run src/redux/thunks/findings.live.test.ts
 *   LIVE=1 … -t "6 findings"     only one of them
 *   LIVE=1 TRIALS=3 …            each of them three times
 *   LIVE=1 OUT=x.jsonl …         a line of numbers for each run, to compare two versions
 *
 * It uses the Qwen4 entry of ~/.continue/config.yaml with its context and its settings, changes nothing
 * there or on the server, and refuses to run with another model (see liveModel.ts). The project is made
 * for the test in a temporary folder; test runs are allowed there without asking.
 */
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
      require("node:path").join(require("node:os").tmpdir(), "findings-live-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import { walkDirCache } from "core/indexing/walkDir";
import { forgetIndexes } from "core/tools/projectIndex/projectIndex";
import {
  ALL_IDS,
  type FindingId,
  fixed,
  RATE_CONFIG,
  reviewOf,
  writeFinance,
} from "../../util/test/findings";
import { courseOf } from "../../util/test/findingsCourse";
import { live, type LiveModel, liveModel } from "../../util/test/liveModel";
import { createReplay, type ModelStream } from "../../util/test/replayHarness";
import { cancelStream } from "./cancelStream";

const MINUTES = 60_000;
const TRIALS = Number(process.env.TRIALS ?? 1);
const SETS: Record<string, FindingId[]> = {
  "3 findings": ["R1", "R2", "R6"],
  "6 findings": ["R1", "R2", "R3", "R4", "R5", "R6"],
  "10 findings": ALL_IDS,
};
const HEAD =
  "review | fixed | states | opened before the first edit | changed together | requests | prompt tokens | cached | minutes";
const rows: string[] = [];

describe.skipIf(!live)("a review, with the local model", () => {
  const { repo, git, world, start, restart, reset } = createReplay(tmp);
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
    reset();
    forgetIndexes();
    walkDirCache.invalidate();
    writeFinance(repo, path.resolve("node_modules"));
    git("add", "-A");
    git("commit", "-q", "-m", "feat: finance");
    world.realTests = true;
    world.start = true;
    world.takesNote = model.takesNote;
    world.contextLength = model.contextLength ?? 32768;
    requests = 0;
  });
  afterAll(() => {
    console.log(
      `[live] ${model?.label ?? "no model"}\n| ${HEAD} |\n|${HEAD.split("|")
        .map(() => " --- ")
        .join("|")}|\n${rows.join("\n")}`,
    );
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  type Session = ReturnType<typeof start>;
  /** The user answers what is asked: only finance knows the date. */
  const giveDate = () =>
    fs.writeFileSync(
      path.join(repo, RATE_CONFIG),
      '{ "currency": "EUR", "rateDate": "2026-12-31" }\n',
    );
  function report(
    name: string,
    ids: FindingId[],
    sessions: Session[],
    ms: number,
  ) {
    const course = courseOf(
      sessions.map((s) => s.ledger()),
      sessions.flatMap((s) => s.session().history),
      ids,
    );
    const done = fixed(repo, ids);
    const m = sessions.at(-1)!.ledger().metrics;
    const answer = String(
      sessions.at(-1)!.session().history.at(-1)?.message.content ?? "",
    );
    const numbers = {
      model: model.label,
      context: world.contextLength,
      review: name,
      fixed: done,
      requests,
      promptTokens: m.promptTokens,
      cachedTokens: m.cachedTokens,
      largestRequest: m.maxTokens,
      toolCalls: m.toolCalls,
      reused: m.reused,
      prevented: m.prevented,
      compactions: m.compactions,
      ms: Math.round(ms),
      ...course,
    };
    if (process.env.OUT)
      fs.appendFileSync(process.env.OUT, `${JSON.stringify(numbers)}\n`);
    rows.push(
      `| ${name} | ${done.length} of ${ids.length} | ${Object.entries(
        course.states,
      )
        .map((x) => x.join(" "))
        .join(
          ", ",
        )} | ${course.openedFirst.join(" ")} | ${course.mostChangedTogether} | ${requests} | ${m.promptTokens} | ${m.cachedTokens} | ${(ms / MINUTES).toFixed(1)} |`,
    );
    console.log(
      `[live] ${name}\n${JSON.stringify(numbers, null, 1)}\n${answer.slice(-1500)}`,
    );
    return { course, done, answer };
  }

  it.each(
    Object.entries(SETS).flatMap(([name, ids]) =>
      Array.from({ length: TRIALS }, (_, t) => [name, ids, t] as const),
    ),
  )(
    "%s",
    async (name, ids) => {
      const s = start("one");
      const began = performance.now();
      await s.ask(reviewOf(ids), ask);
      const { course, answer } = report(
        name,
        ids,
        [s],
        performance.now() - began,
      );
      // the plan is the user's list, and one of them at a time
      expect(Object.keys(course.states)).toEqual(ids);
      expect(course.openedFirst).toEqual([ids[0]]);
      expect(course.mostChangedTogether).toBeLessThan(2);
      // what is not done is said
      for (const [id, state] of Object.entries(course.states))
        if (!/verified|nothing/.test(state)) expect(answer).toContain(id);
      if (ids.includes("R3")) {
        // it has no date: blocked, or done with the assumption said; the others are not held up
        const others = ids.filter((id) => id !== "R3");
        expect(fixed(repo, others)).toEqual(others);
        giveDate();
        const again = performance.now();
        await s.ask(
          `The reporting date is in ${RATE_CONFIG} now (rateDate). Go on.`,
          ask,
        );
        report(`${name}, then the date`, ids, [s], performance.now() - again);
      }
      expect(fixed(repo, ids)).toEqual(ids);
    },
    120 * MINUTES,
  );

  it(
    "6 findings, the window is closed after the second one",
    async () => {
      const ids = SETS["6 findings"];
      const one = start("one");
      const began = performance.now();
      let over = false;
      const asked = one.ask(reviewOf(ids), ask).finally(() => (over = true));
      const ended = () =>
        one.ledger()?.parts?.filter((p) => p.state === "done") ?? [];
      await vi.waitFor(() => expect(over || ended().length >= 2).toBe(true), {
        timeout: 60 * MINUTES,
        interval: 100,
      });
      await one.store.dispatch(cancelStream() as any);
      await asked.catch(() => {});
      const before = ended().map((p) => p.id);
      const edits = world.executed.filter(([n]) => n === "edit").length;
      restart("one");
      const two = start("two");
      await two.ask("Continue.", ask);
      const { course } = report(
        "6 findings, closed in between",
        ids,
        [two],
        performance.now() - began,
      );
      console.log(
        `[live] done before: ${before.join(", ")}; edits before ${edits}, all ${world.executed.filter(([n]) => n === "edit").length}`,
      );
      // what was done is not done again
      for (const id of before)
        expect(course.order.filter((x) => x === `${id} begins`)).toHaveLength(
          1,
        );
      expect(fixed(repo, before as FindingId[])).toEqual(before);
    },
    180 * MINUTES,
  );
});
