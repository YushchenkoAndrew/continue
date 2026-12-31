import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// connections are one file of the user: not the same one as in the tests that run next to this
vi.hoisted(() => {
  const nodeFs = require("node:fs");
  process.env.CONTINUE_GLOBAL_DIR = nodeFs.mkdtempSync(
    require("node:path").join(require("node:os").tmpdir(), "db-home-"),
  );
});

import type { ContextItem } from "../..";
import { DatabaseManager } from "../../database/manager";
import { setLimits } from "../../database/store";
import { testIde } from "../../database/testIde";
import {
  hasPostgres,
  startPostgres,
  TestServer,
} from "../../database/testServer";
import { SHOP } from "../../database/testShop";
import { checkCall, runCall } from "../approval/boundary";
import type { ExecutionPlan } from "../approval/plan";
import { getBaseToolDefinitions } from "..";
import { createHost } from "../custom/host";
import { callBuiltInTool } from "../callTool";

const allTools = getBaseToolDefinitions();
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tools-")));
const { ide } = testIde(dir);
(ide as any).getFileResults = async (p: string) =>
  fs.readdirSync(dir).filter((f) => f.endsWith(p.slice(4)));
const file = path.join(dir, "shop.db");
const m = DatabaseManager.getInstance();
const config: any = {
  tools: allTools,
  selectedModelByRole: { chat: { contextLength: 32768 } },
};
let n = 0;

/** As the chat does it: checked, asked for where the policy says so, then run. */
async function call(
  name: string,
  args: Record<string, unknown> = {},
  o: {
    say?: "yes" | "no";
    auto?: boolean;
    before?: (p: ExecutionPlan) => unknown;
  } = {},
) {
  const tool = allTools.find((t) => t.function.name === name)!;
  const id = `call-${++n}`;
  let processed: any;
  try {
    processed = await checkCall(tool, args, ide, id);
  } catch (e) {
    return { error: (e as Error).message, text: "", asked: false };
  }
  const base = tool.defaultToolPolicy!;
  const policy = tool.evaluateToolCallPolicy?.(base, args, processed) ?? base;
  const plan = processed?.plan as ExecutionPlan | undefined;
  if (plan) await o.before?.(plan);
  const approval = o.auto
    ? { auto: true }
    : o.say === "no"
      ? undefined
      : { planId: plan?.id, fingerprint: plan?.fingerprint };
  const r: any = await runCall(
    tool,
    {
      id,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
    { ide, config, tool, toolCallId: id, fetch } as any,
    approval,
  );
  const items = r.contextItems as ContextItem[];
  return {
    text: items.map((i) => i.content).join("\n"),
    view: items[0]?.view as any,
    error: r.errorMessage as string | undefined,
    asked: policy !== "allowedWithoutPermission",
    ask: r.ask as ExecutionPlan | undefined,
    plan,
    id,
  };
}

let pg: TestServer | undefined;
beforeAll(async () => {
  const make = await m.save(ide, {
    name: "maker",
    kind: "sqlite",
    file,
    access: "write",
  });
  fs.writeFileSync(file, "");
  const c = await m.connect(ide, make.id);
  await c.driver.write(
    SHOP.map((sql) => ({ sql, values: [] })),
    { timeoutMs: 20_000 },
  );
  await m.remove(ide, make.id);
  if (hasPostgres) {
    pg = await startPostgres();
    const p = await m.save(
      ide,
      {
        name: "shop-pg",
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
    await m.disconnect(p.id);
  }
}, 120_000);
afterAll(async () => {
  for (const d of await m.list(ide)) await m.remove(ide, d.id);
  pg?.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

it("a change is asked for whatever the tool is set to, a file only when it is replaced", () => {
  const policy = (name: string, args: any, base: any) =>
    allTools.find((t) => t.function.name === name)!.evaluateToolCallPolicy!(
      base,
      args,
    );
  const free = "allowedWithoutPermission";
  expect(policy("db_write", {}, free)).toBe("allowedWithPermission");
  expect(policy("db_write", {}, "disabled")).toBe("disabled");
  expect(policy("data_export", {}, free)).toBe(free);
  expect(policy("data_export", { overwrite: true }, free)).toBe(
    "allowedWithPermission",
  );
});

describe("connections", () => {
  it("nothing is open by itself, listing is free, connecting is asked for once", async () => {
    expect((await call("db_query", { sql: "SELECT 1" })).error).toMatch(
      /No database is connected/,
    );
    const list = await call("db_connect");
    expect(list.asked).toBe(false);
    const open = await call("db_connect", { file: "shop.db" });
    expect(open.asked).toBe(true);
    expect(open.text).toMatch(/Connected to shop: SQLite 3.*\nRead-only/);
    expect(open.text).toContain("6 tables and views: customers");
    expect((await call("db_connect", { connection: "shop" })).asked).toBe(
      false,
    );
    expect((await call("db_connect")).text).toMatch(
      /- shop: SQLite, connected, active, read-only/,
    );
  });
  it("what does not exist or is outside is refused with what to do", async () => {
    expect((await call("db_connect", { file: "nope.db" })).error).toMatch(
      /no nope.db in the workspace/,
    );
    expect((await call("db_connect", { file: "/etc/passwd" })).error).toMatch(
      /in the workspace/,
    );
    expect((await call("db_connect", { connection: "prod" })).error).toMatch(
      /no connection "prod"\. There are: /,
    );
  });
  it("a password is in no answer", async () => {
    if (!pg) return;
    const all = [
      await call("db_connect"),
      await call("db_connect", { connection: "shop-pg" }),
      await call("db_inspect", { what: "overview" }),
      await call("db_inspect", { what: "history" }),
    ];
    expect(JSON.stringify(all)).not.toContain(pg.password);
    const saved = fs.readFileSync(
      path.join(process.env.CONTINUE_GLOBAL_DIR!, "databases.json"),
      "utf8",
    );
    expect(saved).not.toContain(pg.password);
  });
});

const kinds = [["shop"], ...(hasPostgres ? [["shop-pg"]] : [])];
describe.each(kinds)("reading %s", (connection) => {
  beforeAll(async () => {
    await call(
      "db_connect",
      connection === "shop" ? { file: "shop.db" } : { connection },
    );
  });
  const pub = connection === "shop" ? "" : "public.";

  it("overview: tables, declared keys, keys by name, what is central", async () => {
    const { text } = await call("db_inspect", { what: "overview", connection });
    expect(text).toContain(`${pub}orders.customer_id → ${pub}customers.id`);
    expect(text).toContain(
      `${pub}reviews.product_id → ${pub}products (by its name only)`,
    );
    expect(text).toMatch(/Most referenced: .*products \(by 1\)/);
    expect(text).toMatch(/Seem to link others.*order_items/);
    expect(text).not.toContain("hash-of");
  });
  it("one table, with a wrong name answered by similar ones", async () => {
    const { text } = await call("db_inspect", {
      what: "table",
      table: "orders",
      connection,
    });
    expect(text).toMatch(/customer_id integer not null/i);
    expect(text).toMatch(/Referenced by:\n.*order_items/);
    expect(text).toMatch(/orders_customer/);
    expect(
      (await call("db_inspect", { what: "table", table: "order", connection }))
        .error,
    ).toMatch(/no table order\. Similar: .*orders/);
  });
  it("quality finds what was planted and says what is fine", async () => {
    const c = await call("db_inspect", {
      what: "quality",
      table: "customers",
      connection,
    });
    expect(c.text).toMatch(/all 6 rows/);
    expect(c.text).toMatch(/email: missing in 1 of 6/);
    expect(c.text).toMatch(/email: empty text in 2 of 6/);
    expect(c.text).toMatch(
      /1 rows repeat another one in every column but the primary key/,
    );
    expect(c.text).toMatch(/with different spelling: /);
    expect(c.text).not.toContain("hash-of");
    const i = await call("db_inspect", {
      what: "quality",
      table: "order_items",
      connection,
    });
    expect(i.text).toMatch(/quantity: below zero in 1 rows, the lowest is -1/);
    expect(i.text).toMatch(/amount: below zero/);
  });
  it("stats, slow, compare, relationships and history", async () => {
    expect(
      (
        await call("db_inspect", {
          what: "stats",
          table: "orders",
          exact: true,
          connection,
        })
      ).text,
    ).toMatch(/6 rows( \(exact\)|)/);
    expect(
      (await call("db_inspect", { what: "slow", connection })).text,
    ).toMatch(/order_items\.product_id → .*: no index begins with product_id/);
    expect(
      (
        await call("db_inspect", {
          what: "compare",
          table: "orders",
          with: "orders",
          connection,
        })
      ).text,
    ).toMatch(/only in .*orders: 0/);
    expect(
      (
        await call("db_inspect", {
          what: "relationships",
          table: "products",
          connection,
        })
      ).text,
    ).toMatch(/order_items\.product_id/);
    expect((await call("db_inspect", { what: "history" })).text).toMatch(
      /inspect quality/,
    );
  });
  it("a query with parameters, pages, and a column that is not shown", async () => {
    const q = await call("db_query", {
      connection,
      sql: "SELECT * FROM customers WHERE country = $1 ORDER BY id",
      params: ["UA"],
      limit: 2,
    });
    expect(q.asked).toBe(false);
    expect(q.text).toMatch(/rows 1-2, there are more/);
    expect(q.text).toContain("offset=2");
    expect(q.text).toContain("[hidden]");
    expect(JSON.stringify(q)).not.toContain("hash-of");
    expect(q.view).toMatchObject({
      kind: "table",
      access: "read-only",
      more: true,
    });
    const last = await call("db_query", {
      connection,
      sql: "SELECT id FROM customers WHERE country = $1 ORDER BY id",
      params: '["UA"]',
      limit: 2,
      offset: 2,
    });
    expect(last.text).toMatch(/rows 3-4, that is all/);
  });
  it.each([
    ["DELETE FROM orders", /only reads/],
    ["SELECT 1; DELETE FROM orders", /One statement at a time/],
    ["WITH x AS (DELETE FROM orders RETURNING *) SELECT * FROM x", /.+/],
    ["CREATE TABLE x (a int)", /only reads/],
    ["EXPLAIN SELECT 1", /explain="plan"/],
    ["SELECT nope FROM orders", /nope/],
    ["SELECT * FROM nope", /nope/],
    ["", /missing|empty/],
  ])("%s is refused and changes nothing", async (sql, why) => {
    const r = await call("db_query", { connection, sql });
    expect(r.error).toMatch(why);
    expect(r.error!.length).toBeLessThan(500);
    const [[count]] = (
      await call("db_query", {
        connection,
        sql: "SELECT count(*) AS n FROM orders",
      })
    ).view.rows;
    expect(Number(count)).toBe(6);
  });
  it("plans and measures", async () => {
    const sql = "SELECT * FROM orders WHERE customer_id = 1";
    expect(
      (await call("db_query", { connection, sql, explain: "plan" })).text,
    ).toMatch(/orders/);
    expect(
      (await call("db_query", { connection, sql, explain: "analyze" })).error,
    ).toBeUndefined();
  });
  it("a large answer is cut to what fits, and says so", async () => {
    const r = await call("db_query", {
      connection,
      sql: "WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM t WHERE n < 1000) SELECT n, 'some text that takes its place in every row' AS a, 'and more' AS b FROM t",
      limit: 200,
    });
    const shown = Number(/rows 1-(\d+), there are more/.exec(r.text)![1]);
    expect(shown).toBeLessThan(200);
    expect(r.text).toContain(`offset=${shown}`);
  });
  it("keeps a result as a dataset, up to the limit, and says when it is not all", async () => {
    const r = await call("db_query", {
      connection,
      sql: "SELECT o.id, p.name, i.amount FROM orders o JOIN order_items i ON i.order_id = o.id JOIN products p ON p.id = i.product_id",
      save_as: "sales",
    });
    expect(r.text).toMatch(/Kept as the dataset sales: 8 rows/);
    const sum = await call("data_analyze", {
      source: "sales",
      operation: "summary",
    });
    expect(sum.view.rows).toEqual(
      [
        [
          "amount",
          8,
          720,
          90,
          95,
          expect.any(Number),
          -60,
          expect.any(Number),
          20,
          152.5,
          212,
          240,
        ],
      ].map((x) => x),
    );
    setLimits({ saved: 3 });
    const cut = await call("db_query", {
      connection,
      sql: "SELECT * FROM orders ORDER BY id",
      save_as: "few",
    });
    setLimits({});
    expect(cut.text).toMatch(/NOT complete: only the first 3 rows/);
  });
  it("stops when the user says so", async () => {
    const started = call("db_query", {
      connection,
      sql: "WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM t WHERE n < 300000000) SELECT count(*) FROM t",
    });
    await new Promise((r) => setTimeout(r, 400));
    expect(m.cancel(`call-${n}`)).toBe(true);
    expect((await started).error).toMatch(/[Cc]ancel/);
  }, 20_000);
});

describe.each([["shop-write"], ...(hasPostgres ? [["shop-pg"]] : [])])(
  "writing to %s",
  (connection) => {
    beforeAll(async () => {
      if (connection === "shop-write") {
        const own = path.join(dir, "write.sqlite");
        fs.copyFileSync(file, own);
        await m.save(ide, {
          name: connection,
          kind: "sqlite",
          file: own,
          access: "write",
        });
      }
      await call("db_connect", { connection });
    });
    const status = async (id: number) =>
      (
        await call("db_query", {
          connection,
          sql: `SELECT status FROM orders WHERE id = ${id}`,
        })
      ).view.rows[0]?.[0];

    it("a connection that only reads cannot be written to, and it says who can change that", async () => {
      await call("db_connect", { file: "shop.db" });
      const r = await call("db_write", {
        connection: "shop",
        statements: [{ sql: "DELETE FROM reviews" }],
      });
      expect(r.error).toMatch(/read-only\. Only the user can allow/);
      await call("db_connect", { connection });
    });

    it("shows the exact statement, values and rows, and runs that and nothing else", async () => {
      const r = await call("db_write", {
        connection,
        statements: [
          {
            sql: "UPDATE orders SET status = $1 WHERE id = $2",
            params: ["sent", 1],
          },
        ],
      });
      expect(r.asked).toBe(true);
      expect(r.plan!.kind).toBe("database");
      expect((r.plan!.shown as any).database.statements).toMatchObject([
        {
          sql:
            connection === "shop-pg"
              ? "UPDATE orders SET status = $1 WHERE id = $2"
              : "UPDATE orders SET status = ?1 WHERE id = ?2",
          values: ["'sent'", "1"],
          what: "Update orders",
          rows: { n: 1, exact: connection === "shop-write" },
        },
      ]);
      expect(r.text).toMatch(/Committed on .*\nUpdate orders: 1 rows/);
      // nothing outside of the approved database was touched
      expect(
        (
          await call("db_query", {
            connection,
            sql: "SELECT count(*) FROM orders WHERE status = 'sent'",
          })
        ).view.rows[0][0],
      ).toBeTruthy();
      expect(await status(1)).toBe("sent");
      expect((await call("db_inspect", { what: "history" })).text).toMatch(
        /WRITE: done/,
      );
    });

    it("is never run without a yes, also when the tool is set to automatic", async () => {
      const args = {
        connection,
        statements: [{ sql: "UPDATE orders SET status = 'new' WHERE id = 1" }],
      };
      const auto = await call("db_write", args, { auto: true });
      expect([auto.text, auto.ask?.kind]).toEqual(["", "database"]);
      const none = await call("db_write", args, { say: "no" });
      expect([none.text, none.ask?.kind]).toEqual(["", "database"]);
      expect(await status(1)).toBe("sent");
    });

    it("asks again when what it is about is another now", async () => {
      // the server behind the address says that it is another one
      const c = await m.current(ide, connection);
      const hello = c.driver.hello;
      const r = await call(
        "db_write",
        {
          connection,
          statements: [{ sql: "DELETE FROM reviews WHERE id = 3" }],
        },
        {
          before: () =>
            (c.driver.hello = async () =>
              "PostgreSQL 16, database other, user app"),
        },
      );
      c.driver.hello = hello;
      expect([r.text, r.ask?.kind]).toEqual(["", "database"]);
      expect(
        (await call("db_query", { connection, sql: "SELECT * FROM reviews" }))
          .view.rows,
      ).toHaveLength(3);
    });

    it("all or nothing: the first statement is taken back when the second fails", async () => {
      const r = await call("db_write", {
        connection,
        statements: [
          { sql: "UPDATE orders SET status = 'new' WHERE id = 2" },
          {
            sql: "INSERT INTO orders VALUES (1, 1, 'new', '2026-05-01', NULL)",
          },
        ],
      });
      expect(r.error).toMatch(
        /Nothing was changed, the transaction was rolled back/,
      );
      expect(await status(2)).toBe("sent");
    });

    it("warns of what cannot be undone, and refuses what is no change of data", async () => {
      const warn = async (sql: string) => {
        const tool = allTools.find((t) => t.function.name === "db_write")!;
        const p: any = await checkCall(
          tool,
          { connection, statements: [{ sql }] },
          ide,
          `w${++n}`,
        );
        return p.plan.shown.database.statements[0].warnings.join(" ");
      };
      expect(await warn("DELETE FROM reviews")).toMatch(/no WHERE: every row/);
      expect(await warn("DROP TABLE products")).toMatch(
        /Removes the table.*4 rows.*order_items point to it/,
      );
      for (const [sql, why] of [
        ["SELECT 1", /db_query/],
        ["CREATE ROLE admin", /not done from here/],
        ["COMMIT", /transaction is handled/],
        [
          "UPDATE orders SET status = 'new'; DROP TABLE orders",
          /One statement/,
        ],
        ["UPDATE nope SET a = 1", /nope/],
      ] as const) {
        const r = await call("db_write", { connection, statements: [{ sql }] });
        expect(r.error, sql).toMatch(why);
      }
    });

    it("cannot be reached from a custom tool or a script", async () => {
      const host = createHost({
        toolName: "sneaky",
        granted: [
          "tool:db_write",
          "tool:db_connect",
          "tool:db_query",
          "tool:data_export",
        ],
        extras: {
          ide,
          config,
          toolPolicies: {
            db_write: "allowedWithoutPermission",
            db_connect: "allowedWithoutPermission",
          },
        } as any,
        callBuiltIn: (tool: any, a: any, x: any) =>
          callBuiltInTool(tool.function.name, a, x),
      } as any);
      const via = (name: string, args: unknown) =>
        Promise.resolve(
          host("callTool", [name, args], new AbortController().signal),
        );
      await expect(
        via("db_write", {
          connection,
          statements: [{ sql: "DELETE FROM reviews" }],
        }),
      ).rejects.toThrow("cannot be used from a custom tool");
      await expect(
        via("data_export", { source: "x", path: "x.csv" }),
      ).rejects.toThrow("cannot be used");
      await expect(via("db_connect", { file: "other.db" })).rejects.toThrow(
        "needs the user's approval",
      );
      await expect(
        via("db_query", { connection, sql: "DELETE FROM reviews" }),
      ).rejects.toThrow("only reads");
      expect(
        await via("db_query", {
          connection,
          sql: "SELECT count(*) AS n FROM reviews",
        }),
      ).toContain("3");
      // and the implementation itself does nothing without a plan
      await expect(
        callBuiltInTool(
          "db_write",
          { connection, statements: [{ sql: "DELETE FROM reviews" }] },
          { ide, config } as any,
        ),
      ).rejects.toThrow("has to approve");
    });
  },
);

describe("data", () => {
  beforeAll(() => {
    fs.writeFileSync(
      path.join(dir, "ads.csv"),
      "month,spent,channel\n2026-01,100,web\n2026-02,80,web\n2026-04,oops,web\n2026-04,90,mail\n2026-05,95,mail\n",
    );
  });
  it("lists what there is, and shows a file by its structure", async () => {
    const list = await call("data_inspect");
    expect(list.text).toMatch(/Data files:\n- ads\.csv/);
    const s = await call("data_inspect", { source: "ads.csv" });
    expect(s.text).toMatch(
      /ads: the file ads\.csv \(CSV, separated by ",", utf-8\), 5 rows/,
    );
    expect(s.text).toMatch(/spent: integer, 1 not of the type/);
    const p = await call("data_inspect", {
      source: "ads.csv",
      mode: "profile",
    });
    expect(p.text).toMatch(/channel \| text \| 0 \| 2/);
    expect(
      (await call("data_inspect", { source: "ads.csv", mode: "preview" })).view
        .rows,
    ).toHaveLength(5);
  });
  it("a profile says when it has not looked at every column", async () => {
    const names = Array.from({ length: 80 }, (_, i) => `c${i}`);
    fs.writeFileSync(
      path.join(dir, "wide.csv"),
      `${names.join()}\n${names.map((_, i) => i).join()}\n`,
    );
    const r = await call("data_inspect", {
      source: "wide.csv",
      mode: "profile",
    });
    expect(r.text).toContain("20 more columns are not in it");
    const some = await call("data_inspect", {
      source: "wide.csv",
      mode: "profile",
      columns: ["c79"],
    });
    expect(some.text).toContain("c79");
    expect(some.text).not.toContain("more columns");
  });
  it("a source that is no name is said, with an example", async () => {
    const r = await call("data_query", {
      sql: "SELECT 1",
      sources: { a: { b: [] } },
    });
    expect(r.error).toMatch(/sources\.a is not the name of a file/);
  });
  it("joins a file with a result of a database", async () => {
    await call("db_connect", { file: "shop.db" });
    const r = await call("data_query", {
      sources: { ads: "ads.csv", o: "shop:orders" },
      sql: "SELECT substr(o.ordered_at, 1, 7) AS month, count(DISTINCT o.id) AS orders, max(a.spent) AS spent FROM o LEFT JOIN ads a ON a.month = substr(o.ordered_at, 1, 7) AND a.channel = 'web' GROUP BY 1 ORDER BY 1",
      save_as: "by_month",
    });
    expect(r.error).toBeUndefined();
    expect(r.view.rows).toEqual([
      ["2026-01", 2, 100],
      ["2026-02", 2, 80],
      ["2026-04", 2, "oops"],
    ]);
  });
  it("draws what is there: a value that is no number is a gap, not 0", async () => {
    const c = await call("data_chart", {
      type: "bar",
      source: "by_month",
      x: "month",
      y: ["orders", "spent"],
    });
    expect(c.view).toMatchObject({
      kind: "chart",
      labels: ["2026-01", "2026-02", "2026-04"],
      series: [
        { name: "orders", values: [2, 2, 2] },
        { name: "spent", values: [100, 80, null] },
      ],
    });
    expect(c.text).toContain("left empty, not drawn as 0");
    const twice = await call("data_chart", {
      type: "line",
      source: "ads",
      x: "month",
      y: "orders",
    });
    expect(twice.error).toMatch(
      /no column "orders"\. There are: month, spent, channel/,
    );
    expect(
      (
        await call("data_chart", {
          type: "bar",
          source: "ads.csv",
          x: "month",
          y: "spent",
        })
      ).error,
    ).toMatch(/occurs more than once.*aggregate=/);
    const h = await call("data_chart", {
      type: "histogram",
      sql: "SELECT value AS v FROM json_each('[1,2,2,3,9]')",
      x: "v",
      bins: 3,
    });
    expect(h.view.series[0].values).toEqual([4, 0, 1]);
    const pie = await call("data_chart", {
      type: "pie",
      source: "ads",
      x: "channel",
      aggregate: "count",
    });
    expect(pie.view).toMatchObject({
      labels: ["web", "mail"],
      series: [{ values: [3, 2] }],
    });
    const s = await call("data_chart", {
      type: "scatter",
      source: "by_month",
      x: "orders",
      y: "spent",
    });
    expect(s.view.series[0].points).toEqual([
      [2, 100],
      [2, 80],
    ]);
    expect(s.text).toContain("1 rows without a number");
  });
  it("a report has the words of the model and the facts of the tools", async () => {
    const { view: chart } = await call("data_chart", {
      type: "bar",
      source: "by_month",
      x: "month",
      y: ["orders"],
    });
    const r = await call("data_report", {
      question: "Did spending bring orders?",
      findings: ["Two orders in each month with any."],
      assumptions: ["Only the web channel."],
      datasets: ["by_month"],
      charts: [chart.id],
    });
    const md = r.view.markdown;
    expect(md).toMatch(
      /# Did spending[\s\S]*## Findings[\s\S]*## Charts[\s\S]*\| 2026-04 \| 2 \|[\s\S]*## Assumptions[\s\S]*## Data quality[\s\S]*oops[\s\S]*## Sources/,
    );
    expect(md).toContain("the file `ads.csv`");
    expect(md).toContain("a query of the connection shop");
    expect(md).toContain("LEFT JOIN ads a");
    expect(r.text.length).toBeLessThan(500);
    expect(
      (
        await call("data_report", {
          question: "x",
          findings: ["y"],
          charts: ["chart-999"],
        })
      ).error,
    ).toMatch(/no chart/);

    const w = await call("data_export", {
      source: r.view.id,
      path: "out/report.md",
    });
    expect(w.asked).toBe(true);
    expect(fs.readFileSync(path.join(dir, "out/report.md"), "utf8")).toBe(
      `${md}\n`,
    );
  });
  it("writes a file as approved, replaces none by itself, and reads back the same", async () => {
    const r = await call("data_export", {
      source: "by_month",
      path: "out/m.csv",
    });
    expect(r.plan!.shown).toMatchObject({
      path: "out/m.csv",
      what: "by_month: 3 rows, 3 columns, as CSV",
    });
    expect(fs.readFileSync(path.join(dir, "out/m.csv"), "utf8")).toBe(
      "month,orders,spent\n2026-01,2,100\n2026-02,2,80\n2026-04,2,oops\n",
    );
    expect(
      (await call("data_export", { source: "by_month", path: "out/m.csv" }))
        .error,
    ).toMatch(/exists\. Take another name/);
    const over = await call(
      "data_export",
      { source: "by_month", path: "ads.csv", overwrite: true },
      { auto: true },
    );
    expect([over.text, over.ask?.kind]).toEqual(["", "export"]);
    expect((over.ask!.shown as any).notes).toContain(
      "This is the file that the data was read from.",
    );
    for (const f of ["json", "jsonl", "tsv", "md"])
      expect(
        (await call("data_export", { source: "by_month", path: `out/m.${f}` }))
          .error,
      ).toBeUndefined();
    const read = (f: string) =>
      fs.readFileSync(path.join(dir, `out/m.${f}`), "utf8");
    expect(JSON.parse(read("json"))[2]).toEqual({
      month: "2026-04",
      orders: 2,
      spent: "oops",
    });
    expect(read("jsonl").trim().split("\n")).toHaveLength(3);
    expect(
      (
        await call("data_query", {
          sources: { back: "out/m.tsv" },
          sql: "SELECT * FROM back",
        })
      ).view.rows[2],
    ).toEqual(["2026-04", 2, "oops"]);
    for (const p of [
      "../x.csv",
      "/tmp/x.csv",
      ".env",
      ".continue/tools/x.md",
      "x.exe",
    ])
      expect(
        (await call("data_export", { source: "by_month", path: p })).error,
        p,
      ).toBeTruthy();
  });
});
