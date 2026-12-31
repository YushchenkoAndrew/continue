import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// connections are one file of the user: not the same one as in the tests that run next to this
vi.hoisted(() => {
  const nodeFs = require("node:fs");
  process.env.CONTINUE_GLOBAL_DIR = nodeFs.mkdtempSync(
    require("node:path").join(require("node:os").tmpdir(), "visual-home-"),
  );
});

import { DatabaseManager } from "../../database/manager";
import { testIde } from "../../database/testIde";
import {
  hasPostgres,
  startPostgres,
  TestServer,
} from "../../database/testServer";
import { SHOP, writeShop } from "../../database/testShop";
import { pageOf, textOf } from "../../datasets/export";
import { badFormat, formatValue } from "../../datasets/format";
import { DatasetStore } from "../../datasets/store";
import type { ChartView, TableView } from "../../datasets/types";
import { brokenView } from "../../datasets/view";
import { getBaseToolDefinitions } from "..";
import { checkCall, runCall } from "../approval/boundary";

const tools = getBaseToolDefinitions();
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "visual-")));
const { ide } = testIde(dir);
const m = DatabaseManager.getInstance();
const store = DatasetStore.getInstance();
const config: any = {
  tools,
  selectedModelByRole: { chat: { contextLength: 32768 } },
};
let n = 0;
async function call(name: string, args: Record<string, unknown>) {
  const tool = tools.find((t) => t.function.name === name)!;
  const id = `v${++n}`;
  await checkCall(tool, args, ide, id);
  const r: any = await runCall(
    tool,
    {
      id,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
    { ide, config, tool, toolCallId: id, fetch } as any,
    {},
  );
  const items = r.contextItems as any[];
  const view = items[0]?.view;
  // whatever a tool gives to the chat can be drawn there, also after it was saved
  if (view)
    expect(brokenView(JSON.parse(JSON.stringify(view)))).toBeUndefined();
  return {
    text: items.map((i) => i.content).join("\n"),
    error: r.errorMessage as string | undefined,
    chart: view as ChartView,
    table: view as TableView,
  };
}
const put = (name: string, text: string) =>
  fs.writeFileSync(path.join(dir, name), text);
const resultOf = (text: string) => /kept as (result_\d+)/.exec(text)![1];
const page = (t: TableView, o: object = {}) =>
  pageOf({
    ...t.data!,
    columns: t.columns.map((c) => c.key ?? c.name),
    offset: 0,
    limit: 100,
    ...o,
  });

let pg: TestServer | undefined;
beforeAll(async () => {
  await writeShop(dir);
  const lite = await m.save(ide, {
    name: "lite",
    kind: "sqlite",
    file: path.join(dir, "data/shop.db"),
    access: "read",
  } as any);
  await m.connect(ide, lite.id);
  if (!hasPostgres) return;
  pg = await startPostgres();
  const p = await m.save(
    ide,
    {
      name: "pg",
      kind: "postgres",
      host: "127.0.0.1",
      port: pg.port,
      database: "postgres",
      user: "owner",
      ssl: "off",
      access: "write",
    },
    pg.password,
  );
  const c = await m.connect(ide, p.id);
  await c.driver.write(
    SHOP.map((sql) => ({ sql, values: [] })),
    { timeoutMs: 20_000 },
  );
}, 120_000);
afterAll(async () => {
  for (const d of await m.list(ide)) await m.remove(ide, d.id);
  pg?.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe.each([
  ["lite", "substr(o.ordered_at, 1, 7)"],
  ["pg", "to_char(o.ordered_at, 'YYYY-MM')"],
])("results of %s", (connection, month) => {
  const sql = `SELECT ${month} AS month, p.name AS product, sum(i.amount) AS total FROM order_items i JOIN orders o ON o.id = i.order_id JOIN products p ON p.id = i.product_id GROUP BY 1, 2 ORDER BY 1, 2`;
  it.skipIf(connection === "pg" && !hasPostgres)(
    "a chart and a table of what was just queried, without asking the database again",
    async () => {
      const q = await call("db_query", { connection, sql });
      const source = resultOf(q.text);
      const asked = m.history.length;
      const c = await call("data_chart", {
        type: "bar",
        source,
        x: "month",
        y: ["total"],
        group: "product",
        stacked: false,
        unit: "EUR",
        x_format: "month",
        title: "Monthly sales",
        note: "What was paid per product.",
      });
      expect(c.chart).toMatchObject({
        type: "bar",
        title: "Monthly sales",
        note: "What was paid per product.",
        y: "EUR",
        from: `${connection} (${source})`,
        xFormat: "month",
        labels: ["2026-01", "2026-02", "2026-04"],
      });
      // numeric of PostgreSQL comes as text, and is drawn as the number it is
      expect(
        Object.fromEntries(c.chart.series.map((s) => [s.name, s.values])),
      ).toEqual({
        Desk: [150, 150, null],
        Lamp: [40, 20, 20],
        Chair: [240, null, -60],
        Shelf: [null, null, 160],
      });
      const t = await call("data_table", {
        source,
        columns: ["product", "total"],
        sort: "total desc",
        labels: { total: "Revenue" },
        formats: { total: "currency:EUR" },
      });
      expect(t.table).toMatchObject({
        display: true,
        shown: "7 rows, 2 of 3 columns".replace(
          "7",
          String(t.table.data!.rows),
        ),
        columns: [
          { name: "product", key: "product", numeric: false },
          {
            name: "Revenue",
            key: "total",
            numeric: true,
            format: "currency:EUR",
          },
        ],
      });
      expect(t.table.rows[0]).toEqual(["Chair", 240]);
      expect(t.text).toMatch(/1 other columns are not in it/);
      expect(t.text).toMatch(/Do not write it out again/);
      expect(m.history.length).toBe(asked);
    },
  );
});

describe("results by name", () => {
  it("an incomplete one says so on everything that is made of it", async () => {
    const q = await call("db_query", {
      connection: "lite",
      sql: "SELECT name, price FROM products ORDER BY name",
      limit: 2,
    });
    const source = resultOf(q.text);
    const c = await call("data_chart", {
      type: "bar",
      source,
      x: "name",
      y: "price",
    });
    expect(c.chart.notes).toEqual([
      "Not all of the data: only rows 1-2 of the query.",
    ]);
    expect((await call("data_table", { source })).table.notes![0]).toMatch(
      /NOT complete: only rows 1-2/,
    );
  });
  it("works in SQL, in a report, and after an analysis", async () => {
    const a = await call("db_query", {
      connection: "lite",
      sql: "SELECT id, name FROM products",
    });
    const b = await call("db_query", {
      connection: "lite",
      sql: "SELECT product_id, amount FROM order_items",
    });
    const joined = await call("data_query", {
      sql: `SELECT p.name, sum(i.amount) AS total FROM ${resultOf(b.text)} i JOIN ${resultOf(a.text)} p ON p.id = i.product_id GROUP BY 1 ORDER BY 2 DESC`,
    });
    expect(joined.table.rows[0]).toEqual(["Desk", 300]);
    const f = await call("data_analyze", {
      source: resultOf(joined.text),
      operation: "summary",
      columns: ["total"],
    });
    expect(f.error).toBeUndefined();
    const r = await call("data_report", {
      question: "What sells?",
      findings: ["Desk"],
      datasets: [resultOf(joined.text)],
    });
    expect(r.text).toMatch(/report-\d+ is shown/);
    const freq = await call("data_analyze", {
      source: resultOf(b.text),
      operation: "frequency",
      columns: ["product_id"],
    });
    const chart = await call("data_chart", {
      type: "pie",
      source: resultOf(freq.text),
      x: freq.table.columns[0].name,
      y: [freq.table.columns.find((c, i) => i > 0 && c.numeric)!.name],
    });
    expect(chart.chart.type).toBe("pie");
  });
  it("secret columns stay hidden on every way", async () => {
    const q = await call("db_query", {
      connection: "lite",
      sql: "SELECT id, name, password_hash FROM customers",
    });
    const t = await call("data_table", { source: resultOf(q.text) });
    const all = JSON.stringify([q, t, await page(t.table)]);
    expect(all).not.toContain("hash-of-ann");
    expect(t.table.notes!.join()).toMatch(/password_hash are not shown/);
    // a file has them, and neither the table nor what is saved from it
    put("users.csv", "name,password\nann,pw-S3cret\n");
    const f = await call("data_table", { source: "users.csv" });
    expect(
      JSON.stringify([
        f,
        await page(f.table),
        await textOf({
          ...f.table.data!,
          columns: ["name", "password"],
          names: ["name", "password"],
          format: "csv",
        }),
      ]),
    ).not.toContain("pw-S3cret");
  });
});

it("calls of one answer: a later one names what an earlier one is still making", async () => {
  put(
    "late.csv",
    `k,v\n${Array.from({ length: 30_000 }, (_, i) => `k${i},${i}`).join("\n")}\n`,
  );
  const all = await Promise.all([
    call("data_table", { source: "late" }),
    call("data_chart", { type: "histogram", source: "late.csv", x: "v" }),
    call("data_chart", {
      type: "histogram",
      sql: "SELECT v FROM late",
      x: "v",
    }),
    call("db_query", {
      connection: "lite",
      sql: "SELECT id, name FROM products",
      save_as: "goods",
    }),
    call("data_table", { source: "goods" }),
  ]);
  expect(all.map((r) => r.error)).toEqual(all.map(() => undefined));
  expect(all[0].table.data!.rows).toBe(30_000);
  expect((await call("data_table", { source: "never" })).error).toMatch(
    /no dataset "never"/,
  );
});

describe("large data", () => {
  const rows = 12_345;
  beforeAll(() =>
    put(
      "big.csv",
      `day,n,m\n${Array.from({ length: rows }, (_, i) => {
        const d = new Date(Date.UTC(1990, 0, 1 + i)).toISOString().slice(0, 10);
        return `${d},${i === 7000 ? 99999 : i % 100},${i % 7}`;
      }).join("\n")}\n`,
    ),
  );
  it("a table keeps a preview in the chat and reaches the rest while the window is open", async () => {
    const { table: t, text } = await call("data_table", { source: "big.csv" });
    expect(t.rows).toHaveLength(200);
    expect(t).toMatchObject({
      more: true,
      shown: "12,345 rows",
      data: { name: "big", rows },
    });
    expect(text.length).toBeLessThan(6000);
    // the largest of all, not of the first 200
    expect(
      (await page(t, { limit: 1, sort: { column: "n", desc: true } }))![0][1],
    ).toBe(99999);
    expect(await page(t, { offset: rows - 2, limit: 10 })).toHaveLength(2);
    const csv = await textOf({
      ...t.data!,
      columns: ["n", "day"],
      names: ["N", "Day"],
      format: "csv",
      sort: { column: "n", desc: true },
    });
    expect(csv!.split("\n").slice(0, 2)).toEqual(["N,Day", "99999,2009-03-02"]);
    expect(csv!.trim().split("\n")).toHaveLength(rows + 1);
    // under the same name there can be other data after a restart
    expect(
      await page({ ...t, data: { ...t.data!, key: "x:1" } }),
    ).toBeUndefined();
    expect(await page(t, { columns: ["nope"] })).toBeUndefined();
    expect(await page(t, { sort: { column: 'n" --' } })).toBeUndefined();
  });
  it("a line keeps every peak and says what is left out", async () => {
    const c = await call("data_chart", {
      type: "line",
      source: "big.csv",
      x: "day",
      y: ["n", "m"],
    });
    expect(c.chart.labels!.length).toBeLessThanOrEqual(1500);
    expect(Math.max(...(c.chart.series[0].values as number[]))).toBe(99999);
    expect(c.chart.labels![0]).toBe("1990-01-01");
    expect([...c.chart.labels!].sort()).toEqual(c.chart.labels);
    expect(c.chart.notes!.join()).toMatch(
      /Drawn from [\d,]+ of 12,345 points: the lowest and the highest/,
    );
    const s = await call("data_chart", {
      type: "scatter",
      source: "big.csv",
      x: "n",
      y: "m",
    });
    expect(s.chart.series[0].points!.length).toBeLessThanOrEqual(2000);
    expect(s.chart.notes!.join()).toMatch(/Every 7th of 12,345 points/);
    expect(
      (
        await call("data_chart", {
          type: "line",
          sql: "SELECT 'name ' || day AS d, n FROM big",
          x: "d",
          y: "n",
        })
      ).error,
    ).toMatch(/12345 names are too many/);
  });
  it("the preview is bounded by its text as well", async () => {
    put(
      "wide.jsonl",
      Array.from({ length: 300 }, (_, i) =>
        JSON.stringify(
          Object.fromEntries(
            Array.from({ length: 30 }, (_, k) => [
              `c${k}`,
              `${i} ${"x".repeat(100)}`,
            ]),
          ),
        ),
      ).join("\n"),
    );
    const { table: t } = await call("data_table", { source: "wide.jsonl" });
    expect(JSON.stringify(t).length).toBeLessThan(80_000);
    expect(t.columns).toHaveLength(30);
    expect(t.more).toBe(true);
  });
});

describe("charts", () => {
  beforeAll(() =>
    put(
      "visits.csv",
      "month,web,mail,ms\n2026-01,10,5,12\n2026-02,,7,30\n2026-03,14,oops,18\n",
    ),
  );
  it("area, stacked, with names, unit and format", async () => {
    const c = await call("data_chart", {
      type: "area",
      source: "visits.csv",
      x: "month",
      y: ["web", "mail"],
      stacked: true,
      labels: { web: "Website", mail: "Newsletter", month: "Month" },
      unit: "visits",
      format: "integer",
    });
    expect(c.chart).toMatchObject({
      type: "area",
      stacked: true,
      x: "Month",
      y: "visits",
      format: "integer",
      series: [
        { name: "Website", values: [10, null, 14] },
        { name: "Newsletter", values: [5, 7, null] },
      ],
    });
    expect(c.chart.notes!.join()).toMatch(
      /2 values are missing: they add nothing/,
    );
  });
  it("a histogram counts rows, whatever its numbers are", async () => {
    const h = await call("data_chart", {
      type: "histogram",
      source: "visits.csv",
      x: "ms",
      bins: 2,
      format: "ms",
      unit: "ms",
    });
    expect(h.chart.y).toBe("rows");
    expect(h.chart.format).toBeUndefined();
    expect(h.chart.labels![0]).toMatch(/^12 ms to /);
  });
  it.each<[string, object, RegExp]>([
    [
      "type",
      { type: "radar", x: "month" },
      /`type` must be one of|type is one of/,
    ],
    ["no source", { type: "bar", x: "month", source: undefined }, /Of what\?/],
    [
      "a column",
      { type: "bar", x: "month", y: ["clicks"] },
      /no column "clicks"\. There are: month, web, mail, ms/,
    ],
    [
      "a label",
      { type: "bar", x: "month", y: ["web"], labels: { nope: "x" } },
      /no column "nope"/,
    ],
    [
      "two names alike",
      {
        type: "bar",
        x: "month",
        y: ["web", "mail"],
        labels: { web: "x", mail: "x" },
      },
      /same name/,
    ],
    [
      "format",
      { type: "bar", x: "month", y: ["web"], format: "euros" },
      /no format\. There are: integer/,
    ],
    [
      "stacked line",
      { type: "line", x: "month", y: ["web"], stacked: true },
      /for bar and area/,
    ],
    ["no numbers", { type: "bar", x: "web", y: ["month"] }, /nothing to draw/],
    [
      "both ways",
      { type: "bar", x: "month", data: [{ month: 1 }], from: "user" },
      /data stands alone/,
    ],
  ])("refuses with what is possible: %s", async (_, args, why) => {
    const r = await call("data_chart", { source: "visits.csv", ...args }).catch(
      (e) => ({ error: e.message }),
    );
    expect(r.error).toMatch(why);
  });
  it("an empty result, and values below zero in a stack", async () => {
    put("empty.csv", "a,b\n");
    expect(
      (
        await call("data_chart", {
          type: "bar",
          source: "empty.csv",
          x: "a",
          y: "b",
        })
      ).error,
    ).toMatch(/nothing to draw/);
    const t = await call("data_table", { source: "empty.csv" });
    expect(t.table).toMatchObject({ rows: [], shown: "0 rows" });
    expect(
      (
        await call("data_chart", {
          type: "bar",
          sql: "SELECT 'a' AS k, -1 AS v, 2 AS w",
          x: "k",
          y: ["v", "w"],
          stacked: true,
        })
      ).error,
    ).toMatch(/below zero cannot be stacked/);
  });
});

describe("values that come with the call", () => {
  const data = [
    { run: "before", ms: 120, note: "cold" },
    { run: "after", ms: "80.5", note: null },
  ];
  it("a comparison as table and chart, with where it is from", async () => {
    const t = await call("data_table", {
      data,
      from: "the user's message",
      title: "Runs",
    });
    expect(t.table).toMatchObject({
      title: "Runs",
      from: "given by the agent, from the user's message",
      rows: [
        ["before", 120, "cold"],
        ["after", 80.5, null],
      ],
    });
    expect(t.table.columns.map((c) => c.numeric)).toEqual([false, true, false]);
    // the model has written them itself
    expect(t.text).not.toContain("cold");
    const c = await call("data_chart", {
      type: "bar",
      data,
      from: "S1ab",
      x: "run",
      y: "ms",
      format: "ms",
    });
    expect(c.chart.series[0].values).toEqual([120, 80.5]);
    expect((await store.list()).some((s) => s.origin.kind === "given")).toBe(
      true,
    );
  });
  it("the forms of chart libraries mean the same", async () => {
    const c = await call("data_chart", {
      type: "bar",
      title: "Monthly sales",
      xKey: "month",
      series: [{ dataKey: "revenue", label: "Revenue" }],
      data: [
        { month: "January", revenue: 1200 },
        { month: "February", revenue: 1550 },
        { month: "March", revenue: null },
      ],
      from: "user",
    });
    expect(c.error).toBeUndefined();
    expect(c.chart).toMatchObject({
      labels: ["February", "January", "March"],
      series: [{ name: "Revenue" }],
      y: "Revenue",
    });
    const columns = await call("data_table", {
      data: { a: [1, 2], b: ["x", "y"] },
      columns: [{ key: "b", label: "Bee" }, "a"],
      from: "user",
    });
    expect(columns.table).toMatchObject({
      columns: [{ name: "Bee" }, { name: "a" }],
      rows: [
        ["x", 1],
        ["y", 2],
      ],
    });
  });
  it.each<[string, unknown, unknown, RegExp]>([
    ["no rows", [], "user", /data is a list of rows/],
    ["no origin", [{ a: 1 }], undefined, /from is missing/],
    [
      "nested",
      [{ a: { b: 1 } }],
      "user",
      /Row 1, a: a value is a text, a number or null/,
    ],
    [
      "too many",
      Array.from({ length: 501 }, () => ({ a: 1 })),
      "user",
      /501 rows; at most 500/,
    ],
  ])("%s is refused", async (_, data, from, why) => {
    const r = await call("data_table", { data, from }).catch((e) => ({
      error: e.message,
    }));
    expect(r.error).toMatch(why);
  });
  it("text that looks like markup stays text", async () => {
    const evil = `<img src=x onerror="alert(1)"><script>1</script>`;
    const t = await call("data_table", {
      data: [{ a: evil }],
      from: evil,
      title: evil,
    });
    expect(t.table.rows[0][0]).toBe(evil);
  });
});

it("a summary shows the key figures of the columns", async () => {
  const t = await call("data_table", {
    source: "visits.csv",
    summary: true,
    columns: ["web"],
  });
  expect(t.table).toMatchObject({
    display: true,
    shown: "1 columns over 3 rows",
  });
  expect(t.table.columns.map((c) => c.name)).toContain("median");
});

it("formats", () => {
  const all = (f: string, ...v: (string | number)[]) =>
    v.map((x) => formatValue(x, f));
  expect(all("integer", 1234567.8, "12", "n/a")).toEqual([
    "1,234,568",
    "12",
    "n/a",
  ]);
  expect(all("percent", 12.345)).toEqual(["12.35%"]);
  expect(all("ratio", 0.12345)).toEqual(["12.35%"]);
  expect(all("currency:EUR", 1234.5, -3)).toEqual(["€1,234.50", "-€3.00"]);
  expect(all("bytes", 512, 1536, 5e9)).toEqual(["512 B", "1.5 KB", "4.66 GB"]);
  expect(all("ms", 12, 1500, 90_000, 7_200_000)).toEqual([
    "12 ms",
    "1.5 s",
    "1.5 min",
    "2 h",
  ]);
  expect(all("month", "2026-02", "2026-02-03T10:00:00Z", "Q1")).toEqual([
    "Feb 2026",
    "Feb 2026",
    "Q1",
  ]);
  // no other day because of a time zone
  expect(all("date", "2026-02-03T23:30:00+02:00", 0, 1770000000000)).toEqual([
    "2026-02-03",
    "1970-01-01",
    "2026-02-02",
  ]);
  expect(all("datetime", "2026-02-03 23:30:05", "2026-02-03")).toEqual([
    "2026-02-03 23:30:05",
    "2026-02-03",
  ]);
  expect(formatValue(1234567, "currency:USD", true)).toBe("1.2M USD");
  expect(
    ["currency", "currency:eur", "percent:2", 3, "x"].filter(
      (f) => !badFormat(f),
    ),
  ).toEqual([]);
});

it("a saved panel that is damaged is known as such", () => {
  const chart = {
    kind: "chart",
    title: "t",
    from: "f",
    type: "line",
    x: "x",
    y: "y",
    labels: ["a"],
    series: [{ name: "s", values: [1] }],
  };
  const table = {
    kind: "table",
    title: "t",
    from: "f",
    columns: [{ name: "a" }],
    rows: [[1]],
  };
  expect(brokenView(chart)).toBeUndefined();
  expect(brokenView(table)).toBeUndefined();
  for (const [bad, why] of [
    [null, /nothing/],
    [{ ...chart, type: "radar" }, /no type of chart/],
    [{ ...chart, series: [{ name: "s", values: ["1"] }] }, /no numbers/],
    [{ ...chart, series: [{ name: "s", values: [1, 2] }] }, /do not fit/],
    [{ ...chart, series: [{ name: "s", values: [null] }] }, /missing/],
    [{ ...chart, labels: undefined }, /no labels/],
    [
      { ...chart, type: "pie", series: [{ name: "s", values: [0] }] },
      /above zero/,
    ],
    [
      {
        ...chart,
        type: "scatter",
        series: [{ name: "s", points: [[1, null]] }],
      },
      /no numbers/,
    ],
    [{ ...table, rows: [[1, 2]] }, /do not fit/],
    [{ ...table, rows: [[{ a: 1 }]] }, /do not fit/],
    [{ ...table, kind: "map" }, /nothing this version/],
    [
      { kind: "report", title: "t", from: "f", markdown: "x", charts: [{}] },
      /title/,
    ],
  ] as const)
    expect(brokenView(bad)).toMatch(why);
});
