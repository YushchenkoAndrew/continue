import dns from "node:dns/promises";
import * as fs from "node:fs";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "visual-task-"),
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
import { unknownValues } from "../../util/givenValues";
import { createReplay } from "../../util/test/replayHarness";
import { cancelStream } from "./cancelStream";

/**
 * What the user wants to see, from the message to the panel. The model's steps are written here; the
 * tools and the data are the real ones. Whether a model takes these steps is for visualTasks.live.test.ts.
 */
const { repo, world, start, reset, ide } = createReplay(tmp);
const m = DatabaseManager.getInstance();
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
  const p = await m.save(ide, {
    name: "shop",
    kind: "sqlite",
    file,
    access: "read",
  } as any);
  await m.connect(ide, p.id);
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

type Session = ReturnType<typeof start>;
const calls = (s: Session) =>
  s.session().history.flatMap((h) => h.toolCallStates ?? []);
/** As they come back out of a saved chat. */
const views = (s: Session) =>
  JSON.parse(
    JSON.stringify(
      calls(s).flatMap((c) => c.output?.flatMap((i) => i.view ?? []) ?? []),
    ),
  ) as DataView[];
const toolsOf = (s: Session, n = -1): string[] =>
  (s.bodies.at(n) as any).tools.map((t: any) => t.function.name);
const SALES =
  "SELECT substr(o.ordered_at, 1, 7) AS month, sum(i.amount) AS sales FROM order_items i JOIN orders o ON o.id = i.order_id GROUP BY 1 ORDER BY 1";

it("1 and 2: a query, its chart, and in the next message its rows as a table, from the same result", async () => {
  const s = start("one");
  await s.say(ASK.monthly, [
    [["db_query", { sql: SALES }]],
    [
      [
        "data_chart",
        {
          type: "line",
          source: "result_1",
          x: "month",
          y: ["sales"],
          x_format: "month",
        },
      ],
    ],
    "January brought the most: 580. There are no sales in March.",
  ]);
  expect(toolsOf(s, 0)).toEqual(
    expect.arrayContaining(["db_query", "data_chart", "data_table"]),
  );
  expect(s.outputs()[0]).toContain("kept as result_1");
  const real = await rowsOf(file, SALES);
  expect(views(s)[1]).toMatchObject({
    kind: "chart",
    type: "line",
    labels: real.map((r) => r.month),
    series: [{ values: real.map((r) => r.sales) }],
  });
  const asked = m.history().length;
  await s.say(ASK.table, [
    [
      [
        "data_table",
        { source: "result_1", sort: "sales desc", title: "Sales per month" },
      ],
    ],
    "The table is sorted by sales.",
  ]);
  const t = views(s).at(-1) as TableView;
  expect(t).toMatchObject({
    kind: "table",
    display: true,
    title: "Sales per month",
  });
  expect(t.rows[0][1]).toBe(Math.max(...real.map((r) => r.sales)));
  expect(m.history().length).toBe(asked);
  // the chart of the first message is still there
  expect(views(s).filter((v) => v.kind === "chart")).toHaveLength(1);
  expect(views(s).map(brokenView).filter(Boolean)).toEqual([]);
}, 60_000);

it("3: values that the user has typed, as chart and table in one answer; invented ones are not drawn", async () => {
  const data = [
    { parser: "A", ms: 412, mb: 38.5 },
    { parser: "B", ms: 295, mb: 61.2 },
    { parser: "C", ms: 1180, mb: 22 },
  ];
  const s = start("bench");
  await s.say(ASK.benchmark, [
    [
      [
        "data_chart",
        {
          type: "bar",
          data: [...data, { parser: "D", ms: 505 }],
          from: "user",
          x: "parser",
          y: ["ms"],
        },
      ],
    ],
    [
      [
        "data_chart",
        {
          type: "bar",
          data,
          from: "user",
          x: "parser",
          y: ["ms"],
          format: "ms",
        },
      ],
      [
        "data_table",
        { data, from: "user", title: "Parsers", labels: { mb: "Memory, MB" } },
      ],
    ],
    "B is the fastest and takes the most memory.",
  ]);
  const [bad, chart, table] = calls(s);
  expect(bad.status).toBe("errored");
  expect(bad.output![0].content).toMatch(
    /1 of the 7 numbers in data is not in anything.*ms 505 \(row 4\)/s,
  );
  expect([chart.status, table.status]).toEqual(["done", "done"]);
  expect(views(s).map((v) => v.kind)).toEqual(["chart", "table"]);
  expect((views(s)[0] as ChartView).series[0].values).toEqual([1180, 412, 295]);
  expect(views(s)[1].from).toBe("given by the agent, from user");
}, 60_000);

it("4: a distribution is counted from the file, with what is missing", async () => {
  const s = start("csv");
  await s.say(ASK.csv, [
    [["data_inspect", { source: "data/visits.csv" }]],
    [
      [
        "data_chart",
        { type: "histogram", source: "data/visits.csv", x: "visits", bins: 10 },
      ],
    ],
    "Most days have fewer than 910 visits; one has 9,000.",
  ]);
  const c = views(s).at(-1) as ChartView;
  const all =
    fs.readFileSync(`${repo}/data/visits.csv`, "utf8").trim().split("\n")
      .length - 1;
  expect(c.series[0].values!.reduce<number>((n, v) => n + (v ?? 0), 0)).toBe(
    all - 4,
  );
  expect(c.series[0].values!.at(-1)).toBe(1);
  expect(c.notes!.join()).toMatch(/4 values are missing or no numbers/);
}, 60_000);

it("5: two sources side by side, with what they say and where", async () => {
  world.fetch = smallWeb;
  const s = start("web");
  await s.say(ASK.sources, [
    [
      [
        "research",
        {
          question: "Default pool size of node-postgres",
          queries: ["node-postgres pool max default"],
        },
      ],
    ],
    [
      [
        "data_table",
        {
          title: "Default pool size",
          from: "the two pages",
          data: [
            {
              source: "node-postgres.com",
              says: "10",
              by: "the makers",
              url: "https://node-postgres.com/apis/pool",
            },
            {
              source: "medium.com",
              says: "100",
              by: "somebody",
              url: "https://medium.com/@x/pool-size",
            },
          ],
        },
      ],
    ],
    "The makers say 10 (https://node-postgres.com/apis/pool).",
  ]);
  expect(calls(s).map((c) => c.status)).toEqual(["done", "done"]);
  expect(views(s).at(-1)).toMatchObject({
    kind: "table",
    rows: [
      ["node-postgres.com", 10, "the makers", expect.any(String)],
      ["medium.com", 100, "somebody", expect.any(String)],
    ],
  });
}, 60_000);

it("a wrong specification says what is possible, and the next one is drawn", async () => {
  const s = start("wrong");
  await s.say(ASK.monthly, [
    [["db_query", { sql: SALES }]],
    [
      [
        "data_chart",
        { type: "bubble", source: "result_9", x: "month", y: ["sales"] },
      ],
    ],
    [
      [
        "data_chart",
        { type: "bar", source: "result_99", x: "month", y: ["sales"] },
      ],
    ],
    [
      [
        "data_chart",
        {
          type: "bar",
          source: /\bresult_\d+/.source,
          x: "month",
          y: ["sales"],
        },
      ],
    ],
    "It did not work.",
  ]);
  const c = calls(s);
  expect(c.slice(1).map((x) => x.status)).toEqual([
    "errored",
    "errored",
    "errored",
  ]);
  expect(c[1].output![0].content).toMatch(
    /"bar"\|"line"|bar, line|must be one of/,
  );
  expect(c[2].output![0].content).toMatch(/no dataset "result_99"/);
}, 60_000);

it("Stop: what was being drawn is not shown", async () => {
  const s = start("stop");
  const running = s.say("Plot the distribution of n", [
    [
      [
        "data_chart",
        {
          type: "histogram",
          x: "n",
          sql: "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 300000000) SELECT n FROM c",
        },
      ],
    ],
    "Never.",
  ]);
  await vi.waitFor(() => expect(calls(s)[0]?.status).toBe("calling"), 20_000);
  await new Promise((r) => setTimeout(r, 300));
  await s.store.dispatch(cancelStream() as any);
  await running.catch(() => {});
  await vi.waitFor(() => expect(calls(s)[0].status).toBe("canceled"), 10_000);
  expect(views(s)).toEqual([]);
  // and the next one is not held up by it
  const next = start("after");
  await next.say("Plot two values: 3 and 4", [
    [
      [
        "data_chart",
        {
          type: "bar",
          x: "k",
          y: ["v"],
          from: "user",
          data: [
            { k: "a", v: 3 },
            { k: "b", v: 4 },
          ],
        },
      ],
    ],
    "There.",
  ]);
  expect(views(next)).toHaveLength(1);
}, 60_000);

describe("values that come with a call", () => {
  const history = (
    user: string,
    output = "",
    status = "done",
    name = "db_query",
  ): any => [
    {
      message: { role: "user", content: user },
      contextItems: [{ content: "attached: 77" }],
    },
    {
      message: { role: "assistant", content: "I guess 555" },
      contextItems: [],
      toolCallStates: [
        {
          status,
          toolCall: { function: { name } },
          output: [{ content: output }],
        },
      ],
    },
  ];
  const check = (h: any, data: any) => unknownValues(h, "data_table", { data });
  it.each<[string, any, any[]]>([
    [
      "as it is, with separators, negative",
      history("1,200 and -3.5 and 2e3"),
      [{ a: 1200, b: -3.5, c: 2000 }],
    ],
    [
      "rounded, and as percent",
      history("", "0.12345 | 1234.5678"),
      [{ a: 12.3, b: 1234.57, c: "12%" }],
    ],
    ["with a unit", history("took 412ms"), [{ a: "412 ms" }]],
    ["attached", history(""), [{ a: 77 }]],
    [
      "the number of the row",
      history("x"),
      [
        { i: 1, a: "u" },
        { i: 2, a: "v" },
      ],
    ],
    [
      "words with numbers in them, null, nothing",
      history("x"),
      [{ a: "PostgreSQL 16", b: null, c: "v0.3.20", d: "2026-01-05" }],
    ],
  ])("%s", (_, h, data) => expect(check(h, data)).toBeUndefined());
  it.each<[string, any, any[]]>([
    ["nowhere", history("x"), [{ a: 42 }]],
    ["only the model has said it", history("x"), [{ a: 555 }]],
    [
      "only in a refused chart",
      history("x", "ms 505", "errored", "data_chart"),
      [{ a: 505 }],
    ],
    ["rounded too far away", history("1234"), [{ a: 1300 }]],
    ["in quotes", history("x"), [{ a: "≈ 98 %" }]],
  ])("not: %s", (_, h, data) =>
    expect(check(h, data)).toMatch(/Only real values are drawn/),
  );
  it("concerns only charts and tables with data", () => {
    expect(
      unknownValues(history("x"), "api_request", { data: [{ a: 42 }] }),
    ).toBeUndefined();
    expect(
      unknownValues(history("x"), "data_chart", { source: "a" }),
    ).toBeUndefined();
  });
});
