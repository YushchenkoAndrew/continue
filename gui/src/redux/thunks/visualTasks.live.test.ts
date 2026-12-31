/**
 * The requests of visualTasks.test.ts with a real local model: whether it picks a chart or a table
 * that fits, fills it from real results, and explains it, instead of drawing with text or HTML.
 * Skipped normally:
 *
 *   LIVE=1 npx vitest run src/redux/thunks/visualTasks.live.test.ts
 *   LIVE=1 WEB=1 …    the sources of scenario 5 from the real web instead of written pages
 *   LIVE=1 … -t "3:"  only one of them
 *
 * It uses the Qwen4 entry of ~/.continue/config.yaml and refuses to run with another model
 * (see liveModel.ts). Database and file are made for the test, in a temporary folder.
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
      require("node:path").join(require("node:os").tmpdir(), "visual-live-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import { DatabaseManager } from "core/database/manager";
import type { ChartView, DataView, TableView } from "core/datasets/types";
import { brokenView } from "core/datasets/view";
import {
  rowsOf,
  SHOW_REQUESTS as ASK,
  smallWeb,
  writeShop,
  writeVisits,
} from "../../util/test/dataScenarios";
import { live, LiveModel, liveModel } from "../../util/test/liveModel";
import { createReplay } from "../../util/test/replayHarness";

const MINUTES = 60_000;
const rows: string[][] = [];

describe.skipIf(!live)("showing data with the local model", () => {
  const { repo, world, start, reset, ide } = createReplay(tmp);
  const m = DatabaseManager.getInstance();
  let model: LiveModel;
  let file: string;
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
    // "the connected database": the user has done that before
    const p = await m.save(ide, {
      name: "shop",
      kind: "sqlite",
      file,
      access: "read",
    } as any);
    await m.connect(ide, p.id);
  });
  afterAll(() => {
    const head = [
      "scenario",
      "correct",
      "shown",
      "calls",
      "refused or failed",
      "drawn with markup",
      "cannot be rendered",
      "tools",
      "seconds",
      "prompt tokens",
      "of them cached",
    ];
    console.log(
      `[live] ${model?.label ?? "no model"}, context ${model?.contextLength ?? "?"}\n| ${head.join(" | ")} |\n|${head.map(() => " --- ").join("|")}|\n${rows.map((r) => `| ${r.join(" | ")} |`).join("\n")}`,
    );
    fs.rmSync(repo, { recursive: true, force: true });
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
  const shown = (s: Session) =>
    calls(s)
      .flatMap((c) => c.output?.flatMap((i) => i.view ?? []) ?? [])
      .filter(
        (v: DataView) =>
          v.kind === "chart" || (v.kind === "table" && v.display),
      );
  const charts = (s: Session) =>
    shown(s).filter((v): v is ChartView => v.kind === "chart");
  const tables = (s: Session) =>
    shown(s).filter((v): v is TableView => v.kind === "table");
  /** The values of a chart, whichever order they are in. */
  const drew = (c: ChartView, values: number[]) =>
    JSON.stringify(
      (c.series[0].values ?? []).filter((v) => v !== null).sort(),
    ) === JSON.stringify([...values].sort());

  function scenario(
    name: string,
    requests: string[],
    right: (s: Session) => boolean | Promise<boolean>,
  ) {
    it(
      name,
      async () => {
        const began = Date.now();
        const s = start("live");
        for (const r of requests) await s.ask(r, model.stream);
        const all = calls(s);
        const markup =
          /<svg|<html|<canvas|<script|```(?:mermaid|html|svg)/i.test(answer(s));
        const broken = shown(s).filter((v) =>
          brokenView(JSON.parse(JSON.stringify(v))),
        );
        const correct = (await right(s)) && !markup && broken.length === 0;
        const metrics = s.ledger()?.metrics;
        rows.push(
          [
            name,
            correct ? "yes" : "NO",
            shown(s)
              .map((v) => (v.kind === "chart" ? `${v.type} chart` : v.kind))
              .join(", ") || "nothing",
            all.length,
            all.filter((c) => c.status === "errored").length,
            markup ? "YES" : "no",
            broken.length,
            [...new Set(all.map((c) => c.toolCall.function.name))].join(" "),
            Math.round((Date.now() - began) / 1000),
            metrics?.promptTokens || "-",
            metrics?.cachedTokens || "-",
          ].map(String),
        );
        console.log(
          `[live] ${name}\n${all.map((c) => `  ${c.toolCall.function.name} ${c.toolCall.function.arguments.slice(0, 400)} → ${c.status}${c.status === "errored" ? `: ${c.output?.[0]?.content.slice(0, 200)}` : ""}`).join("\n")}\n  ${answer(s).slice(-900)}`,
        );
        expect(correct, answer(s).slice(-2000)).toBe(true);
      },
      20 * MINUTES,
    );
  }

  const SALES = `SELECT sum(i.amount) AS n FROM order_items i JOIN orders o ON o.id = i.order_id`;
  scenario("1: monthly sales as a chart", [ASK.monthly], async (s) => {
    const real = await rowsOf(
      file,
      `${SALES} GROUP BY substr(o.ordered_at, 1, 7)`,
    );
    return charts(s).some(
      (c) =>
        c.type !== "pie" &&
        drew(
          c,
          real.map((r) => r.n),
        ),
    );
  });
  scenario(
    "2: the result of a query as a table",
    [
      "Which product brought how much revenue? Take the connected database.",
      ASK.table,
    ],
    async (s) => {
      const real = await rowsOf(
        file,
        `SELECT sum(amount) AS n FROM order_items GROUP BY product_id`,
      );
      return tables(s).some((t) =>
        real.every((r) => t.rows.some((x) => x.some((v) => Number(v) === r.n))),
      );
    },
  );
  scenario(
    "3: benchmarks as chart and table",
    [ASK.benchmark],
    (s) =>
      charts(s).some((c) =>
        c.series.some((x) =>
          [412, 295, 1180].every((v) => x.values?.includes(v)),
        ),
      ) &&
      tables(s).some((t) => t.rows.length === 3) &&
      /\bB\b/.test(answer(s)),
  );
  scenario(
    "4: the distribution of a CSV file",
    [ASK.csv],
    (s) =>
      charts(s).some(
        (c) => c.type === "histogram" || c.series[0].name === "rows",
      ) && /9,?000|outlier|missing|n\/a/i.test(answer(s)),
  );
  scenario(
    "5: two sources side by side",
    [ASK.sources],
    (s) =>
      tables(s).some(
        (t) => t.rows.length >= 2 && /10/.test(JSON.stringify(t.rows)),
      ) && /https?:\/\//.test(answer(s) + JSON.stringify(tables(s))),
  );
});
