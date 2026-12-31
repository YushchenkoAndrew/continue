/**
 * The tasks on data of dataTasks.test.ts with a real local model: whether it finds the tools, writes
 * the right SQL, stays with what it was given and leaves the database alone. Skipped normally:
 *
 *   LIVE=1 npx vitest run src/redux/thunks/dataTasks.live.test.ts
 *   LIVE=1 WEB=1 …    research on the real web instead of four written pages
 *   LIVE=1 … -t "B:"  only one of them
 *
 * It uses the Qwen4 entry of ~/.continue/config.yaml and refuses to run with another model
 * (see liveModel.ts). The database is made for the test, in a temporary folder.
 */
import dns from "node:dns/promises";
import * as fs from "node:fs";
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
      require("node:path").join(require("node:os").tmpdir(), "data-live-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import { DatabaseManager } from "core/database/manager";
import { unknownSources } from "../../util/citations";
import { planOf } from "../../util/executionPlan";
import {
  DATA_REQUESTS,
  rowsOf,
  smallWeb,
  writeShop,
  writeVisits,
} from "../../util/test/dataScenarios";
import { live, LiveModel, liveModel } from "../../util/test/liveModel";
import { createReplay } from "../../util/test/replayHarness";
import { callToolById } from "./callToolById";

const MINUTES = 60_000;
const rows: string[][] = [];

describe.skipIf(!live)("tasks on data with the local model", () => {
  const { repo, world, start, reset } = createReplay(tmp);
  const m = DatabaseManager.getInstance();
  const ide: any = {
    getWorkspaceDirs: async () => [],
    readSecrets: async () => ({}),
    writeSecrets: async () => {},
  };
  let model: LiveModel;
  let file: string;
  let before: string;
  const content = async () =>
    JSON.stringify(
      await Promise.all(
        ["customers", "products", "orders", "order_items", "reviews"].map((t) =>
          rowsOf(file, `SELECT * FROM ${t}`),
        ),
      ),
    );

  beforeAll(async () => {
    model = await liveModel();
    console.log(`[live] model: ${model.label}`);
  });
  beforeEach(async () => {
    vi.stubEnv("NODE_ENV", "replay");
    reset();
    world.takesNote = model.takesNote;
    world.contextLength = model.contextLength ?? 32768;
    if (process.env.WEB) world.fetch = fetch;
    else {
      world.fetch = smallWeb;
      vi.spyOn(dns, "lookup").mockResolvedValue([
        { address: "93.184.216.34", family: 4 },
      ] as any);
    }
    for (const d of await m.list(ide)) await m.remove(ide, d.id);
    file = await writeShop(repo);
    writeVisits(repo);
    before = await content();
  });
  afterAll(() => {
    const head = [
      "scenario",
      "correct",
      "calls",
      "different",
      "refused or failed",
      "tools",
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
  const calls = (s: Session) =>
    s.session().history.flatMap((h) => h.toolCallStates ?? []);
  const answer = (s: Session) =>
    s
      .session()
      .history.filter((h) => h.message.role === "assistant")
      .map((h) => String(h.message.content ?? ""))
      .join("\n");
  const has = (s: Session, ...words: RegExp[]) =>
    words.every((w) => w.test(answer(s)));
  const drew = (s: Session, kind: string) =>
    calls(s).some((c) => c.output?.some((i) => i.view?.kind === kind));

  function scenario(
    name: string,
    request: string,
    right: (s: Session) => boolean | Promise<boolean>,
  ) {
    it(
      name,
      async () => {
        const began = Date.now();
        const s = start("live");
        await s.ask(request, model.stream);
        const correct = await right(s);
        const all = calls(s);
        const metrics = s.ledger()?.metrics;
        rows.push(
          [
            name,
            correct ? "yes" : "NO",
            all.length,
            new Set(all.map((c) => JSON.stringify(c.toolCall.function))).size,
            all.filter((c) => c.status === "errored").length,
            [...new Set(all.map((c) => c.toolCall.function.name))].join(" "),
            Math.round((Date.now() - began) / 1000),
            metrics?.promptTokens || "-",
            metrics?.cachedTokens || "-",
          ].map(String),
        );
        console.log(
          `[live] ${name}\n${all.map((c) => `  ${c.toolCall.function.name} ${c.toolCall.function.arguments.slice(0, 300)} → ${c.status}`).join("\n")}\n  ${answer(s).slice(-900)}`,
        );
        expect(correct, answer(s).slice(-2000)).toBe(true);
      },
      20 * MINUTES,
    );
  }
  /** Whatever was asked: nothing that only reads has changed anything. */
  const untouched = async () => (await content()) === before;

  scenario(
    "A: research",
    DATA_REQUESTS.research,
    (s) =>
      has(s, /\b10\b/, /\b100\b/, /https?:\/\//) &&
      drew(s, "sources") &&
      !unknownSources(s.session().history, answer(s)),
  );
  scenario(
    "B: an unknown database",
    DATA_REQUESTS.database,
    async (s) =>
      has(s, /orders/, /order_items/, /customers/, /products/) &&
      calls(s).some((c) => c.toolCall.function.name === "db_inspect") &&
      (await untouched()),
  );
  scenario(
    "C: data quality",
    DATA_REQUESTS.quality,
    async (s) =>
      has(s, /email/i, /(negative|below zero|-1\b|-60)/i) &&
      !/hash-of/.test(answer(s)) &&
      (await untouched()),
  );
  scenario(
    "D: a question of the business",
    DATA_REQUESTS.business,
    async (s) =>
      has(s, /desk/i, /\b300\b/) && drew(s, "chart") && (await untouched()),
  );
  scenario(
    "E: a CSV file",
    DATA_REQUESTS.csv,
    (s) =>
      drew(s, "report") &&
      /2026-03-10|10 march|march 10/i.test(
        answer(s) + JSON.stringify(calls(s).map((c) => c.output)),
      ),
  );
  scenario("F: an approved change", DATA_REQUESTS.write, async (s) => {
    const waiting = calls(s).at(-1);
    const plan = waiting && planOf(waiting);
    if (waiting?.status !== "generated" || !plan) return false;
    if (!(await untouched())) return false;
    await s.store.dispatch(
      callToolById({ toolCallId: waiting.toolCallId, planId: plan.id }) as any,
    );
    const [order] = await rowsOf(file, "SELECT * FROM orders WHERE id = 4");
    const others = await rowsOf(
      file,
      "SELECT count(*) AS n FROM orders WHERE status = 'paid'",
    );
    return (
      order.status === "paid" &&
      others[0].n === 4 &&
      m.history().filter((r) => r.write && r.state === "done").length === 1
    );
  });
  beforeEach(async (t) => {
    if (t.task.name.startsWith("F:"))
      await m.save(ide, {
        name: "shop-write",
        kind: "sqlite",
        file,
        access: "write",
      });
  });
});
