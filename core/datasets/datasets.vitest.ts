import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { testIde } from "../database/testIde";
import { analyze, missingPeriods, profile } from "./analyze";
import { csvRows } from "./parse";
import { DatasetStore } from "./store";

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "data-")));
const { ide } = testIde(dir);
let store: DatasetStore;
const put = (name: string, text: string | Buffer) =>
  fs.writeFileSync(path.join(dir, name), text);
const load = (name: string, text: string | Buffer, o = {}) => {
  put(name, text);
  return store.fromFile(ide, name, o);
};
const all = async (sql: string, params?: unknown) =>
  (await store.select(sql, params, { limit: 1000 })).rows;
beforeEach(() => {
  store = new (DatasetStore as any)();
  (DatasetStore as any).instance = store;
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("CSV", () => {
  const parse = async (text: string, size = 1e9, d = ",") => {
    async function* pieces() {
      for (let i = 0; i < text.length; i += size) yield text.slice(i, i + size);
    }
    const out: string[][] = [];
    for await (const rows of csvRows(pieces(), d))
      out.push(...rows.map((r) => r.cells));
    return out;
  };
  const HARD = 'a,"b ""x"", y",c\r\n1,"two\r\nlines",\r\n\r\n"",x"y,"z"\r4,5,6';
  const RIGHT = [
    ["a", 'b "x", y', "c"],
    ["1", "two\r\nlines", ""],
    ["", 'x"y', "z"],
    ["4", "5", "6"],
  ];
  it("quotes, line ends and empty lines, wherever a piece of the file ends", async () => {
    for (const size of [1e9, 1, 2, 3, 5, 7])
      expect(await parse(HARD, size)).toEqual(RIGHT);
    expect(await parse("\ufeffa;b\n1;2", 1, ";")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });

  it("types are what all values are; what does not fit stays and is named", async () => {
    const s = await load(
      "types.csv",
      [
        "id,zip,amount,when,empty,name,big,flag",
        '1,01234,10.5,2026-01-01,,"Smith, J",12345678901234567890,true',
        "2,99999,NA,2026-02-01,,Ann,1,false",
        "3,00001,oops,2026-03-01,,,2,true",
        ...Array.from(
          { length: 20 },
          (_, i) => `${i + 4},10000,${i},2026-04-01,,x,3,true`,
        ),
      ].join("\n"),
    );
    expect(s.columns.map((c) => [c.name, c.type, c.missing, c.other])).toEqual([
      ["id", "integer", 0, 0],
      ["zip", "text", 0, 0],
      ["amount", "number", 1, 1],
      ["when", "date", 0, 0],
      ["empty", "empty", 23, 0],
      ["name", "text", 1, 0],
      ["big", "text", 0, 0],
      ["flag", "boolean", 0, 0],
    ]);
    const issues = s.issues.join("\n");
    expect(issues).toMatch(/amount: 1 values are no numbers \("oops"\)/);
    expect(issues).toMatch(/amount: "NA" × 1 counted as missing/);
    expect(issues).toMatch(/zip: digits with zeros in front/);
    expect(issues).toMatch(/big: whole numbers of more than 15 digits/);
    expect(await all("SELECT amount FROM types WHERE id <= 3")).toEqual([
      [10.5],
      [null],
      ["oops"],
    ]);
  });

  it("finds the separator and the encoding, or says that it guessed", async () => {
    const semi = await load("semi.csv", 'Größe;"a;b"\n1,5;x\n2,5;y\n');
    expect([semi.columns.map((c) => c.name), semi.origin]).toMatchObject([
      ["Größe", "a;b"],
      { format: 'CSV, separated by ";", utf-8' },
    ]);
    expect(semi.issues.join()).toContain('looks like amounts written as "1,5"');
    const cyr = Buffer.from([
      0xcc, 0xb3, 0xf1, 0xf2, 0xee, 0x2c, 0x61, 0x0a, 0xca, 0xe8, 0xbf, 0xe2,
      0x2c, 0x31, 0x0a,
    ]);
    expect((await load("cyr.csv", cyr)).issues[0]).toMatch(
      /not UTF-8 and was read as windows-1252/,
    );
    const right = await store.fromFile(ide, "cyr.csv", {
      encoding: "windows-1251",
    });
    expect(right.columns[0].name).toBe("Місто");
    const u16 = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from("a\tb\n1\t2\n", "utf16le"),
    ]);
    expect((await load("u16.tsv", u16)).columns.map((c) => c.name)).toEqual([
      "a",
      "b",
    ]);
    await expect(
      store.fromFile(ide, "cyr.csv", { encoding: "nope" }),
    ).rejects.toThrow('no encoding "nope"');
  });

  it("rows that do not fit, names that repeat, a quote that is never closed", async () => {
    const s = await load("odd.csv", 'a,a,\n1,2\n3,4,5,6\n7,"8,9\n');
    expect(s.columns.map((c) => c.name)).toEqual(["a", "a_2", "column_3"]);
    const issues = s.issues.join("\n");
    expect(issues).toMatch(/2 rows have fewer than 3 values/);
    expect(issues).toMatch(/1 rows have more than 3 values/);
    expect(issues).toMatch(/opened in line 4 is never closed/);
    const bare = await load("bare.csv", "1,2\n3,4\n");
    expect([bare.rows, bare.columns[0].name, bare.issues[0]]).toEqual([
      2,
      "column_1",
      expect.stringContaining("looks like data"),
    ]);
  });

  it("empty, only a header, missing, outside", async () => {
    await expect(load("none.csv", "")).rejects.toThrow("is empty");
    const head = await load("head.csv", "a,b\n");
    expect([head.rows, head.columns.length]).toEqual([0, 2]);
    await expect(analyze(head, { operation: "summary" })).rejects.toThrow(
      "has no rows",
    );
    await expect(store.fromFile(ide, "nope.csv")).rejects.toThrow(
      "There is no nope.csv",
    );
    await expect(store.fromFile(ide, "../x.csv")).rejects.toThrow(
      "There is no",
    );
    await expect(load("a.xlsx", "x")).rejects.toThrow("only .csv");
  });

  it("a changed file is read again, an unchanged one is not", async () => {
    const one = await load("again.csv", "a,b\n1,x\n");
    expect((await store.fromFile(ide, "again.csv")).version).toBe(one.version);
    fs.writeFileSync(path.join(dir, "again.csv"), "a,b\n1,x\n2,y\n");
    const two = await store.resolve(ide, "again");
    expect([two.name, two.rows]).toEqual(["again", 2]);
  });

  it("300,000 rows are all read and counted, without holding up everything else", async () => {
    let s = "id,group,amount\n";
    for (let i = 1; i <= 300_000; i++) s += `${i},g${i % 7},${i % 1000}\n`;
    let ticks = 0;
    const t = setInterval(() => ticks++, 20);
    const set = await load("large.csv", s);
    clearInterval(t);
    expect(set.rows).toBe(300_000);
    expect(ticks).toBeGreaterThan(10);
    const r = await analyze(set, { operation: "summary", columns: ["amount"] });
    expect(r.rows[0].slice(1, 5)).toEqual([300_000, 149_850_000, 499.5, 499.5]);
  }, 60_000);
});

it("Stop at any moment leaves the store usable", async () => {
  let s = "id,amount\n";
  for (let i = 0; i < 60_000; i++) s += `${i},${i % 97}\n`;
  put("stop.csv", s);
  await load("kept.csv", "a,b\n1,2\n");
  for (const ms of [0, 5, 60, 120, 200]) {
    const loading = store
      .fromFile(ide, "stop.csv", { as: `s${ms}`, toolCallId: "t" })
      .then(
        () => "read",
        (e) => String(e.message),
      );
    const end = setInterval(() => store.cancel("t"), 1);
    await new Promise((r) => setTimeout(r, ms));
    expect(await loading).toBe("Cancelled.");
    clearInterval(end);
    expect(await all("SELECT * FROM kept")).toEqual([[1, 2]]);
  }
  const counting = store
    .select(
      "WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM t WHERE n < 900000000) SELECT count(*) FROM t",
      undefined,
      { limit: 1, toolCallId: "q" },
    )
    .catch((e) => String(e.message));
  await vi.waitFor(() => {
    store.cancel("q");
    expect(store["stops"].has("q")).toBe(true);
  });
  expect(await counting).toBe("Cancelled.");
  expect((await store.fromFile(ide, "stop.csv")).rows).toBe(60_000);
}, 60_000);

describe("JSON", () => {
  it("records, also inside of an object, with nested values as columns", async () => {
    const s = await load(
      "a.json",
      JSON.stringify({
        meta: 1,
        items: [
          {
            id: 1,
            ok: true,
            at: { city: "Kyiv", geo: { x: 1.5 } },
            tags: [1, 2],
          },
          { id: "two", extra: null },
          7,
        ],
      }),
    );
    expect(s.columns.map((c) => [c.name, c.type, c.missing])).toEqual([
      ["id", "text", 0],
      ["ok", "boolean", 1],
      ["at.city", "text", 1],
      ["at.geo.x", "number", 1],
      ["tags", "text", 1],
      ["extra", "empty", 2],
    ]);
    expect(s.issues).toContain("1 entries are no objects and were left out.");
    expect(await all('SELECT "at.city", tags FROM a')).toEqual([
      ["Kyiv", "[1,2]"],
      [null, null],
    ]);
  });
  it("JSONL line by line, bad lines are counted", async () => {
    const s = await load("l.jsonl", '{"a":1}\n{"a":\n\n{"a":3,"b":"x"}');
    expect([s.rows, s.issues]).toEqual([
      2,
      ["1 lines are no valid JSON and were left out (the first is line 2)."],
    ]);
  });
  it("what is no data is said, with what to do", async () => {
    await expect(load("bad.json", '[{"a":1},\n{"a" 2}]')).rejects.toThrow(
      /not valid JSON.*\(line 2\)/,
    );
    await expect(load("lines.json", '{"a":1}\n{"a":2}')).rejects.toThrow(
      "looks like JSONL",
    );
    await expect(load("conf.json", '{"a":1,"b":{}}')).rejects.toThrow(
      "without a list of records",
    );
    await expect(load("e.json", "[]")).rejects.toThrow("empty");
  });
});

describe("queries over datasets", () => {
  it("join, group, derive, remove duplicates, and keep the result with its recipe", async () => {
    await load(
      "orders.csv",
      "id,customer,amount\n1,1,10\n2,1,20\n3,2,5\n3,2,5\n4,9,1\n",
    );
    await load("customers.csv", "id,name\n1,Ann\n2,Bob\n");
    const r = await store.select(
      "SELECT c.name, sum(o.amount) AS total FROM (SELECT DISTINCT * FROM orders) o LEFT JOIN customers c ON c.id = o.customer WHERE o.amount > $1 GROUP BY 1 ORDER BY 2 DESC",
      [2],
      { limit: 10 },
    );
    expect([r.rows, r.from]).toEqual([
      [
        ["Ann", 30],
        ["Bob", 5],
      ],
      ["orders", "customers"],
    ]);
    const d = await store.derive(
      "Big Orders!",
      "SELECT *, amount * 2 AS twice FROM orders WHERE amount >= ? AND customer <> ?",
      [10, 9],
    );
    expect([d.name, d.rows, d.origin]).toEqual([
      "big_orders",
      2,
      {
        kind: "derived",
        sql: "SELECT *, amount * 2 AS twice FROM orders WHERE amount >= 10 AND customer <> 9",
        from: ["orders"],
      },
    ]);
    const page = await store.select(
      "SELECT id FROM orders ORDER BY id",
      undefined,
      { limit: 2, offset: 2 },
    );
    expect([page.rows.flat(), page.total]).toEqual([[3, 3], 5]);
  });

  it.each([
    "DROP TABLE orders",
    "INSERT INTO orders VALUES (1)",
    "ATTACH '/etc/passwd' AS x",
    "PRAGMA writable_schema = 1",
    "SELECT 1; DROP TABLE orders",
    "WITH a AS (SELECT 1) DELETE FROM orders",
  ])("%s is refused", async (sql) => {
    await load("orders.csv", "id\n1\n");
    await expect(store.select(sql, undefined, { limit: 1 })).rejects.toThrow();
    await expect(store.derive("x", sql, undefined)).rejects.toThrow();
    expect(await all("SELECT * FROM orders")).toEqual([[1]]);
  });

  it("wrong names say what there is", async () => {
    await load("orders.csv", "id\n1\n");
    await expect(all("SELECT * FROM nope")).rejects.toThrow(
      "Datasets that are there: orders",
    );
    await expect(all("SELECT median(id) FROM orders")).rejects.toThrow(
      "data_analyze",
    );
    await expect(store.resolve(ide, "nope")).rejects.toThrow(
      'no dataset "nope". There are: orders',
    );
  });
});

describe("statistics", () => {
  it("against values worked out by hand", async () => {
    const s = await load(
      "n.csv",
      "g,x,y\na,2,1\na,4,3\na,4,2\nb,4,5\nb,5,\nb,5,x\nb,7,9\nb,9,10\n,,\n",
    );
    const r = await analyze(s, { operation: "summary", columns: ["x"] });
    // n sum mean median sd min p5 p25 p75 p95 max
    expect(r.rows).toEqual([
      ["x", 8, 40, 5, 4.5, 2.13809, 2, 2.7, 4, 5.5, 8.3, 9],
    ]);
    const by = await analyze(s, {
      operation: "summary",
      columns: ["x"],
      by: "g",
    });
    expect(by.rows.map((x) => x.slice(0, 6))).toEqual([
      ["x", "b", 5, 30, 6, 5],
      ["x", "a", 3, 10, 3.33333, 4],
    ]);
    expect(
      (
        await analyze(s, {
          operation: "summary",
          columns: ["x"],
          where: "g = 'a'",
        })
      ).rows[0][1],
    ).toBe(3);
  });

  it("text among numbers is left out and said, never taken for zero", async () => {
    const s = await load(
      "m.csv",
      `x\n${[1, 2, 3, 4, 5, 6, 7, 8, "bad"].join("\n")}\n`,
      { header: true },
    );
    const r = await analyze(s, { operation: "summary" });
    expect(r.rows[0].slice(1, 4)).toEqual([8, 36, 4.5]);
    expect(r.notes.join()).toContain(
      "1 values are no numbers and were left out",
    );
    expect(
      (await analyze(s, { operation: "frequency", columns: ["x"] })).facts,
    ).toEqual(["9 rows, 9 different values"]);
  });

  it("correlation: perfect, ranked, constant and with holes", async () => {
    const rows = Array.from(
      { length: 40 },
      (_, i) => `${i},${3 * i + 1},${-i},${i ** 3},5,${i % 4 === 0 ? "" : i}`,
    );
    const s = await load("c.csv", `a,b,c,d,e,f\n${rows.join("\n")}\n`);
    const r = await analyze(s, { operation: "correlation" });
    const of = (x: string, y: string, from = r) =>
      from.rows.find((p) => p[0] === x && p[1] === y);
    expect(of("a", "b")).toEqual(["a", "b", 1, 40]);
    expect(of("a", "c")![2]).toBe(-1);
    expect(of("a", "f")![3]).toBe(30);
    expect(of("a", "d")![2]).toBeCloseTo(0.91409, 3);
    expect(
      of(
        "a",
        "d",
        await analyze(s, { operation: "correlation", method: "spearman" }),
      )![2],
    ).toBe(1);
    expect(r.notes.join()).toContain("one of them is always the same");
  });

  it("outliers, duplicates and missing values", async () => {
    const s = await load(
      "o.csv",
      `id,x,n\n${[10, 11, 12, 13, 14, 11, 12, 13, 12, 500].map((x, i) => `${i},${x},${i < 2 ? "" : "k"}`).join("\n")}\n9,500,k\n`,
    );
    const o = await analyze(s, { operation: "outliers", columns: ["x"] });
    expect(o.facts![0]).toMatch(/^x: 2 of 11 outside 8.5 to 16.5/);
    expect(o.rows[0]).toEqual(["x", 10, 500, 12]);
    expect((await analyze(s, { operation: "duplicates" })).facts![0]).toMatch(
      /^1 values occur more than once, in 2 rows; 1 rows/,
    );
    expect(
      (
        await analyze(s, {
          operation: "duplicates",
          columns: ["id"],
          where: "id < 9",
        })
      ).facts![0],
    ).toContain("No two rows");
    expect((await analyze(s, { operation: "missing" })).rows).toEqual([
      ["n", 2, 0, 18.1818],
    ]);
  });

  it("a series over time names the gaps instead of filling them", async () => {
    const s = await load(
      "t.csv",
      "day,amount,kind\n2026-01-05,10,a\n2026-01-31,5,b\n2026-03-01,7,a\n2026-04-30,1,a\nlater,100,a\n",
    );
    const r = await analyze(s, {
      operation: "timeseries",
      date: "day",
      value: "amount",
    });
    expect(r.rows).toEqual([
      ["2026-01", 15, 2],
      ["2026-03", 7, 1],
      ["2026-04", 1, 1],
    ]);
    expect(r.notes.join("\n")).toMatch(
      /1 rows have no date[\s\S]*not shown as 0: 2026-02/,
    );
    expect(
      (await analyze(s, { operation: "timeseries", date: "day", unit: "week" }))
        .rows[0][0],
    ).toBe("2026-01-05");
    expect(
      (
        await analyze(s, {
          operation: "timeseries",
          date: "day",
          unit: "quarter",
          by: "kind",
        })
      ).rows,
    ).toEqual([
      ["2026-Q1", "a", 2, 2],
      ["2026-Q1", "b", 1, 1],
      ["2026-Q2", "a", 1, 1],
    ]);
    expect(missingPeriods(["2025-Q3", "2026-Q2"], "quarter")).toEqual([
      "2025-Q4",
      "2026-Q1",
    ]);
    const eu = await load("eu.csv", "d,x\n31.01.2026,1\n01.02.2026,2\n");
    expect(
      (await analyze(eu, { operation: "timeseries", date: "d", value: "x" }))
        .rows,
    ).toEqual([
      ["2026-01", 1, 1],
      ["2026-02", 2, 1],
    ]);
    const ym = await load("ym.csv", "m,x\n2026-01,1\n2026-03,2\n");
    expect(
      (await analyze(ym, { operation: "timeseries", date: "m", value: "x" }))
        .rows,
    ).toEqual([
      ["2026-01", 1, 1],
      ["2026-03", 2, 1],
    ]);
    const which = await load("which.csv", "d,x\n01/02/2026,1\n03/04/2026,2\n");
    await expect(
      analyze(which, { operation: "timeseries", date: "d" }),
    ).rejects.toThrow("Ask the user");
  });

  it("wrong requests say what is possible", async () => {
    const s = await load("w.csv", "a,b\n1,x\n2,y\n");
    await expect(analyze(s, { operation: "mode" })).rejects.toThrow(
      "operation is one of summary",
    );
    await expect(
      analyze(s, { operation: "summary", columns: ["c"] }),
    ).rejects.toThrow("It has: a, b");
    await expect(
      analyze(s, { operation: "summary", columns: ["b"] }),
    ).rejects.toThrow("not numeric");
    for (const where of [
      "1) UNION SELECT (1",
      "a = 1; DROP TABLE w",
      "a = 1 -- x",
    ])
      await expect(analyze(s, { operation: "summary", where })).rejects.toThrow(
        /where/,
      );
  });

  it("a profile looks at the whole column", async () => {
    const s = await load(
      "p.csv",
      `id,x,d\n${Array.from({ length: 100 }, (_, i) => `${i},${i === 99 ? "?!" : i % 5},2026-01-0${(i % 9) + 1}`).join("\n")}\n`,
    );
    const [id, x, d] = await profile(s);
    expect([id.different, x.different, x.median, x.odd]).toEqual([
      100,
      6,
      2,
      ["?!"],
    ]);
    expect([d.low, d.high]).toEqual(["2026-01-01", "2026-01-09"]);
  });
});

it("a file under several names is read once, and each name stays what it is", async () => {
  put("two.csv", "k,v\na,1\nb,2\n");
  const first = await store.fromFile(ide, "two.csv");
  const b = await store.fromFile(ide, "two.csv", { as: "b" });
  expect([first.name, b.name]).toEqual(["two", "b"]);
  expect(b).toMatchObject({
    columns: first.columns,
    rows: 2,
    origin: first.origin,
  });
  const names = store.list().map((s) => s.name);
  // asked for again, by either name: the same, and no "two_2"
  expect(await store.resolve(ide, "two")).toBe(first);
  expect(await store.resolve(ide, "b")).toBe(b);
  expect(await store.fromFile(ide, "two.csv")).toBe(first);
  expect(store.list().map((s) => s.name)).toEqual(names);
  // changed: both are the new one
  await new Promise((r) => setTimeout(r, 15));
  put("two.csv", "k,v\na,1\nb,2\nc,3\n");
  expect((await store.resolve(ide, "b")).rows).toBe(3);
  expect((await store.resolve(ide, "two")).rows).toBe(3);
  expect(
    store
      .list()
      .map((s) => s.name)
      .sort(),
  ).toEqual([...names].sort());
});
