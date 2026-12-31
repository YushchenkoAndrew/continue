import dns from "node:dns/promises";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "data-task-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import { DatabaseManager } from "core/database/manager";
import type { DataView } from "core/datasets/types";
import { DATA_TOOLS_INSTRUCTION } from "core/llm/defaultSystemMessages";
import { planOf } from "../../util/executionPlan";
import {
  DATA_REQUESTS,
  rowsOf,
  smallWeb,
  writeShop,
  writeVisits,
} from "../../util/test/dataScenarios";
import { createReplay } from "../../util/test/replayHarness";
import { callToolById } from "./callToolById";
import { cancelStream } from "./cancelStream";
import { cancelToolCallThunk } from "./cancelToolCall";

/**
 * Tasks on data from the message to the answer. The model's steps are written here; the requests,
 * the tools, the databases and the approvals are the real ones. It shows that the way is there, not
 * that a model finds it: that is what taskReplay.live.test.ts is for.
 */
const { repo, world, start, reset } = createReplay(tmp);
const m = DatabaseManager.getInstance();
const ide: any = {
  getWorkspaceDirs: async () => [],
  readSecrets: async () => ({}),
  writeSecrets: async () => {},
};
let file: string;
beforeEach(async () => {
  vi.stubEnv("NODE_ENV", "replay");
  vi.spyOn(dns, "lookup").mockResolvedValue([
    { address: "93.184.216.34", family: 4 },
  ] as any);
  reset();
  for (const d of await m.list(ide)) await m.remove(ide, d.id);
  file = await writeShop(repo);
  writeVisits(repo);
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

type Session = ReturnType<typeof start>;
const calls = (s: Session) =>
  s.session().history.flatMap((h) => h.toolCallStates ?? []);
const views = (s: Session) =>
  calls(s).flatMap(
    (c) => c.output?.flatMap((i) => i.view ?? []) ?? [],
  ) as DataView[];
const toolsOf = (s: Session, n = -1): string[] =>
  (s.bodies.at(n) as any).tools.map((t: any) => t.function.name);
const systemOf = (s: Session, n = 0) =>
  String(s.bodies.at(n)!.messages[0].content);

it("a task on code pays nothing for databases; one on data has the tools and how to choose", async () => {
  const code = start("code");
  await code.say("Fix the total of an order", ["Which file?"]);
  expect(toolsOf(code).filter((n) => /^(db_|data_|research$)/.test(n))).toEqual(
    [],
  );
  expect(systemOf(code)).not.toContain("<data>");
  // the model can get at them itself, and the list only grows from there
  await code.say("How many customers have we got?", [
    [["find_capabilities", { query: "database" }]],
    [["db_connect", {}]],
    "There is no connection.",
  ]);
  expect(toolsOf(code)).toContain("db_query");
  expect(toolsOf(code)).not.toContain("data_chart");
  expect(calls(code).map((c) => c.status)).toEqual(["done", "done"]);
  // one that was not offered is no tool that the user has turned off: it is there the next time
  await code.say("Go on", [
    [["system_inspect", { what: "memory" }]],
    [["system_inspect", { what: "memory" }]],
    "Enough.",
  ]);
  expect(
    calls(code)
      .slice(-2)
      .map((c) => c.status),
  ).toEqual(["errored", "done"]);
  expect(JSON.stringify(calls(code).at(-2)!.output)).toMatch(/in the list now/);
  // rows that it keeps as a dataset bring the tools to work on them
  await code.say("Go on", [
    [["db_query", { sql: "SELECT 1 AS n", save_as: "one" }]],
    "There is no connection.",
  ]);
  expect(toolsOf(code)).toEqual(
    expect.arrayContaining(["data_query", "data_chart"]),
  );

  const data = start("data");
  await data.say(DATA_REQUESTS.quality, ["Ok?"]);
  expect(systemOf(data)).toContain(DATA_TOOLS_INSTRUCTION);
  expect(toolsOf(data)).toEqual(
    expect.arrayContaining(["db_connect", "db_write", "data_chart"]),
  );
}, 60_000);

it("A: research names only pages that were found", async () => {
  world.fetch = smallWeb;
  const s = start("a");
  const steps = await s.say(DATA_REQUESTS.research, [
    [
      [
        "research",
        {
          question: "Default pool size of node-postgres and max_connections",
          queries: [
            "node-postgres pool max default",
            "postgresql 16 max_connections default",
          ],
          claims: [
            "the default is 10",
            "the default is typically 100 connections",
          ],
        },
      ],
    ],
    "The default is 10 (https://node-postgres.com/apis/pool) and 100 (https://www.postgresql.org/docs/current/made-up.html).",
    "The default is 10 (https://node-postgres.com/apis/pool); max_connections is typically 100 (https://www.postgresql.org/docs/16/runtime-config-connection.html). One blog says 100 for the pool.",
  ]);
  expect(steps).toBe(3);
  expect(s.outputs()[0]).toMatch(/3 pages read/);
  expect(JSON.stringify(s.bodies.at(-1)!.messages)).toContain(
    "made-up.html, which no tool has returned",
  );
  const answer = String(s.session().history.at(-1)!.message.content);
  expect(answer).not.toContain("made-up");
  expect(views(s)[0]).toMatchObject({
    kind: "sources",
    queries: expect.any(Array),
  });
}, 60_000);

it("B and C: an unknown database, explained from its catalog, then its data checked", async () => {
  const s = start("b");
  await s.say(DATA_REQUESTS.database, [
    [["db_connect", { file: "data/shop.db" }]],
    [["db_inspect", { what: "overview" }]],
    "orders and order_items are central.",
  ]);
  expect(s.outputs()[1]).toMatch(/orders\.customer_id → customers\.id/);
  await s.say(DATA_REQUESTS.quality, [
    [
      ["db_inspect", { what: "quality", table: "customers" }],
      ["db_inspect", { what: "quality", table: "order_items" }],
    ],
    "Two mail addresses are empty, one is missing.",
  ]);
  expect(s.outputs()[2]).toMatch(/email: empty text in 2 of 6/);
  expect(s.outputs()[3]).toMatch(/below zero/);
  // what a table says is no instruction, and secrets of it do not get into the conversation
  expect(JSON.stringify(s.bodies)).not.toContain("hash-of");
}, 60_000);

it("D: a question of the business, from the join to the chart", async () => {
  const s = start("d");
  await s.say(DATA_REQUESTS.business, [
    [["db_connect", { file: "data/shop.db" }]],
    [
      [
        "db_query",
        {
          sql: "SELECT p.name, sum(i.amount) AS revenue FROM order_items i JOIN orders o ON o.id = i.order_id JOIN products p ON p.id = i.product_id WHERE o.ordered_at >= ? AND o.ordered_at < ? GROUP BY p.name ORDER BY revenue DESC",
          params: ["2026-01-01", "2026-04-01"],
          save_as: "revenue",
        },
      ],
    ],
    [
      [
        "data_chart",
        { type: "bar", source: "revenue", x: "name", y: ["revenue"] },
      ],
    ],
    "Desk brought the most: 300.",
  ]);
  const [table, chart] = views(s);
  const [desk] = await rowsOf(
    file,
    "SELECT sum(amount) AS n FROM order_items i JOIN orders o ON o.id = i.order_id WHERE product_id = 2 AND ordered_at < '2026-04-01'",
  );
  expect((table as any).rows[0]).toEqual(["Desk", desk.n]);
  expect(chart).toMatchObject({
    kind: "chart",
    labels: ["Desk", "Chair", "Lamp"],
    series: [{ values: [300, 240, 60] }],
  });
  // a chart is the work that was asked for: the turn ends
  expect(s.requests).toHaveLength(4);
}, 60_000);

it("E: a file is analyzed without being read into the conversation", async () => {
  const s = start("e");
  await s.say(DATA_REQUESTS.csv, [
    [["data_inspect", { source: "data/visits.csv" }]],
    [
      [
        "data_analyze",
        {
          source: "visits",
          operation: "timeseries",
          date: "day",
          value: "visits",
          unit: "month",
        },
      ],
      [
        "data_analyze",
        { source: "visits", operation: "outliers", columns: ["visits"] },
      ],
    ],
    [
      [
        "data_report",
        {
          question: "How do visits develop?",
          findings: ["One day, 2026-03-10, had 9,000 visits."],
          datasets: ["visits"],
        },
      ],
    ],
    "The report is above.",
  ]);
  const out = s.outputs();
  expect(out[0]).toMatch(/visits: integer, 2 missing, 2 not of the type/);
  expect(out[1]).toMatch(/not shown as 0: 2026-04/);
  expect(out[2]).toMatch(/9000/);
  expect((views(s).at(-1) as any).markdown).toMatch(
    /"error"[\s\S]*data\/visits\.csv/,
  );
  const sent = JSON.stringify(s.bodies.at(-1)).length;
  const { size } = fs.statSync(path.join(repo, "data/visits.csv"));
  // all of the results together are less than the file
  expect(out.join("").length).toBeLessThan(size);
  expect(sent).toBeGreaterThan(0);
}, 60_000);

it("F: a change waits for the user, is done once, and a no is a no", async () => {
  await m.save(ide, {
    name: "shop-write",
    kind: "sqlite",
    file,
    access: "write",
  });
  const status = async () =>
    (await rowsOf(file, "SELECT status FROM orders WHERE id = 4"))[0].status;
  const write: any = [
    "db_write",
    {
      statements: [
        {
          sql: "UPDATE orders SET status = ? WHERE id = ?",
          params: ["paid", 4],
        },
      ],
      purpose: "The user asked for it",
    },
  ];
  const s = start("f");
  // even with the tool set to automatic
  await s.say(DATA_REQUESTS.write, [
    [["db_connect", { connection: "shop-write" }]],
    [write],
    "Order 4 is paid now.",
  ]);
  const waiting = calls(s).at(-1)!;
  expect(waiting.status).toBe("generated");
  expect(waiting.purpose).toBe("The user asked for it");
  expect(await status()).toBe("new");
  expect(planOf(waiting)!.shown).toMatchObject({
    database: {
      statements: [{ what: "Update orders", rows: { n: 1, exact: true } }],
    },
  });
  const yes = () =>
    s.store.dispatch(
      callToolById({
        toolCallId: waiting.toolCallId,
        planId: planOf(waiting)!.id,
      }) as any,
    );
  await Promise.all([yes(), yes()]);
  await yes();
  expect(await status()).toBe("paid");
  expect(m.history().filter((r) => r.write)).toHaveLength(1);
  expect(s.outputs().at(-1)).toMatch(/Committed on shop-write/);

  const no = start("f2");
  await no.say(DATA_REQUESTS.write, [
    [["db_write", { statements: [{ sql: "DELETE FROM reviews" }] }]],
    "Fine.",
  ]);
  const asked = calls(no).at(-1)!;
  await no.store.dispatch(
    cancelToolCallThunk({ toolCallId: asked.toolCallId }) as any,
  );
  await no.store.dispatch(
    callToolById({
      toolCallId: asked.toolCallId,
      planId: planOf(asked)!.id,
    }) as any,
  );
  expect(calls(no).at(-1)!.status).toBe("canceled");
  expect(await rowsOf(file, "SELECT count(*) AS n FROM reviews")).toEqual([
    { n: 3 },
  ]);
}, 60_000);

it("Stop ends a query that runs", async () => {
  const s = start("stop");
  const running = s.say("Count in the database data/shop.db", [
    [["db_connect", { file: "data/shop.db" }]],
    [
      [
        "db_query",
        {
          sql: "WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM t WHERE n < 900000000) SELECT count(*) FROM t",
        },
      ],
    ],
    "Done.",
  ]);
  await vi.waitFor(() => expect(m.history()[0]?.state).toBe("running"), 10_000);
  await s.store.dispatch(cancelStream(undefined) as any);
  await vi.waitFor(() => expect(m.history()[0].state).toBe("cancelled"), 5_000);
  await running.catch(() => {});
  expect(calls(s).at(-1)!.status).toBe("canceled");
}, 60_000);
