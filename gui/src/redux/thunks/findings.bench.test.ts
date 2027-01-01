/**
 * What a review with six findings costs, and how far it gets, with the same written models on every
 * version of the extension (see findingsModel.ts). Skipped normally:
 *
 *   BENCH=out.jsonl TRIALS=3 npx vitest run src/redux/thunks/findings.bench.test.ts
 *
 * A line for each run. The models are scripts: this measures what the extension makes of the same way
 * of working, not what Qwen4 does (that is findings.live.test.ts).
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeEach, describe, it, vi } from "vitest";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "find-bench-"),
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
  ENTITY,
  type FindingId,
  fixed,
  IDS,
  reviewOf,
  SOLUTIONS,
  writeFinance,
} from "../../util/test/findings";
import { reader, stepper } from "../../util/test/findingsModel";
import { measure } from "../../util/test/measure";
import { createReplay } from "../../util/test/replayHarness";

const OUT = process.env.BENCH;
/** `SETS=3,6,10`: how many findings. */
const SETS: Record<string, FindingId[]> = {
  3: ["R1", "R2", "R6"],
  6: IDS,
  10: ALL_IDS,
};
const sets = (process.env.SETS ?? "6").split(",");
const CONTEXTS = (process.env.CONTEXTS ?? "32768,98304").split(",").map(Number);

describe.skipIf(!OUT)("six findings", () => {
  const { repo, git, world, start, reset } = createReplay(tmp);
  beforeEach(() => void vi.stubEnv("NODE_ENV", "replay"));
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  for (const context of CONTEXTS)
    for (const n of sets)
      for (const [name, model] of Object.entries(
        n === "6" ? { reader, stepper } : { reader },
      ))
        it(`${name}, ${n} findings, at ${context}`, async () => {
          const ids = SETS[n];
          const REVIEW = reviewOf(ids);
          for (
            let trial = 0;
            trial < Number(process.env.TRIALS ?? 1);
            trial++
          ) {
            reset();
            forgetIndexes();
            walkDirCache.invalidate();
            writeFinance(repo, path.resolve("node_modules"));
            git("add", "-A");
            git("commit", "-q", "-m", "feat: finance");
            world.realTests = true;
            world.start = process.env.START !== "0";
            world.contextLength = context;
            const s = start("one");
            const began = performance.now();
            await s.say(REVIEW, model(repo, 80, ids));
            const ms = Math.round(performance.now() - began);
            const calls = s
              .session()
              .history.flatMap((h) => h.toolCallStates ?? []);
            const about = (c: (typeof calls)[number]) =>
              JSON.stringify(c.parsedArgs ?? {});
            const firstEdit = calls.findIndex((c) =>
              /edit/.test(c.toolCall.function.name),
            );
            const before = calls.slice(
              0,
              firstEdit < 0 ? undefined : firstEdit,
            );
            const t = s.ledger();
            const m = measure(s.bodies, world.executed, (f) =>
              f.includes(ENTITY) ? 634 : 0,
            );
            const history = s.session().history;
            const line = {
              version: process.env.VERSION ?? "",
              model: name,
              findings: ids.length,
              context,
              trial,
              ms,
              ...m,
              fixed: fixed(repo, ids).join(" "),
              // findings whose files were opened before anything was changed
              openedFirst: ids
                .filter((id) =>
                  before.some((c) =>
                    SOLUTIONS[id].reads.some((f) => about(c).includes(f)),
                  ),
                )
                .join(" "),
              mostEditsInOneAnswer: Math.max(
                0,
                ...history.map(
                  (h) =>
                    (h.toolCallStates ?? []).filter((c) =>
                      /edit/.test(c.toolCall.function.name),
                    ).length,
                ),
              ),
              testRuns: calls.filter(
                (c) =>
                  c.toolCall.function.name === "run_tests" &&
                  c.status === "done",
              ).length,
              status: t.status,
              blocker: t.blocker,
              requestKept: `${t.request.length} of ${REVIEW.length}`,
              deliverable: t.deliverable,
              compactions: t.metrics.compactions,
              answer: String(history.at(-1)?.message.content ?? "").slice(
                0,
                200,
              ),
            };
            fs.appendFileSync(OUT!, `${JSON.stringify(line)}\n`);
            if (process.env.SHOW) {
              console.log(
                history
                  .map(
                    (h) =>
                      `${h.message.role}: ${String(h.message.content ?? "").slice(0, Number(process.env.SHOW))}${(h.toolCallStates ?? []).map((c) => `\n   ${c.toolCall.function.name} ${about(c).slice(0, 160)} [${c.status}]`).join("")}`,
                  )
                  .join("\n"),
              );
              console.log(s.requests.at(-1));
            }
            execFileSync("git", ["checkout", "-q", "."], { cwd: repo });
          }
        }, 300_000);
});
