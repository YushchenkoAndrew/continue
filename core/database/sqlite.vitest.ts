import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import sqlite3 from "sqlite3";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { DatabaseError, ReadOptions } from "./driver";
import { connectSqlite } from "./sqlite";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-"));
const file = path.join(dir, "shop.db");
export const exec = (sql: string, at = file) =>
  new Promise<void>((resolve, reject) => {
    const db = new sqlite3.Database(at, () =>
      db.exec(sql, (e) => db.close(() => (e ? reject(e) : resolve()))),
    );
  });
const driver = (f = file) =>
  connectSqlite(
    { id: "s", name: "s", kind: "sqlite", access: "write", file: f },
    undefined,
    { concurrent: 1 },
  );
const O: ReadOptions = { limit: 50, timeoutMs: 5000, maxChars: 50_000 };
const fails = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("it did not fail");
    },
    (e) => e as DatabaseError,
  );
const print = () =>
  createHash("sha256").update(fs.readFileSync(file)).digest("hex");

beforeEach(async () => {
  fs.rmSync(file, { force: true });
  await exec(`
    CREATE TABLE categories (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
    CREATE TABLE products (id INTEGER PRIMARY KEY, category_id INT REFERENCES categories(id) ON DELETE CASCADE, name TEXT, price REAL CHECK (price >= 0), raw BLOB);
    CREATE INDEX by_category ON products (category_id);
    CREATE VIEW cheap AS SELECT * FROM products WHERE price < 5;
    INSERT INTO categories (name) VALUES ('Tea'), ('Coffee');
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
      INSERT INTO products SELECT i, 1 + i % 2, 'P' || i, i * 1.5, x'0102' FROM n;`);
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("SQLite", () => {
  it("a file that is missing, a folder or something else is told apart, and none is made", async () => {
    expect(
      (await fails(driver(path.join(dir, "no.db")).hello(1))).message,
    ).toContain("There is no file");
    expect(fs.existsSync(path.join(dir, "no.db"))).toBe(false);
    expect((await fails(driver(dir).hello(1))).message).toContain(
      "is not a file",
    );
    const text = path.join(dir, "text.db");
    fs.writeFileSync(
      text,
      "just some text, much longer than the head of a database file ".repeat(
        20,
      ),
    );
    expect((await fails(driver(text).hello(1))).message).toContain(
      "not a SQLite database",
    );
    expect(await driver().hello(1)).toMatch(/^SQLite 3/);
  });

  it("reads with parameters and pages, names stay apart", async () => {
    const r = await driver().read(
      "SELECT p.id, c.id, p.name, p.raw, NULL AS n FROM products p JOIN categories c ON c.id = p.category_id WHERE p.price > ?1 ORDER BY p.id DESC",
      [140],
      { ...O, limit: 2 },
    );
    expect(r.rows).toEqual([
      [100, 1, "P100", "<2 bytes>", null],
      [99, 2, "P99", "<2 bytes>", null],
    ]);
    expect(new Set(r.columns.map((c) => c.name)).size).toBe(5);
    expect(r.more).toBe(true);
    const next = await driver().read(
      "SELECT id FROM products ORDER BY id DESC",
      [],
      { ...O, limit: 2, offset: 98 },
    );
    expect([next.rows.flat(), next.more]).toEqual([[2, 1], false]);
    const none = await driver().read(
      "SELECT id, name FROM products WHERE id < 0",
      [],
      O,
    );
    expect(none).toMatchObject({
      rows: [],
      columns: [{ name: "id" }, { name: "name" }],
    });
  });

  it.each([
    "INSERT INTO categories (name) VALUES ('x')",
    "DELETE FROM products",
    "WITH x AS (SELECT 1) DELETE FROM products",
    "ATTACH '/tmp/other.db' AS o",
    "VACUUM INTO '/tmp/copy-of-it.db'",
    "PRAGMA user_version = 7",
    "SELECT load_extension('x')",
  ])("reading refuses %s, and the file stays as it is", async (sql) => {
    const before = print();
    await fails(driver().read(sql, [], O));
    expect(print()).toBe(before);
    expect(fs.existsSync("/tmp/copy-of-it.db")).toBe(false);
  });

  it("what is behind a second statement is not run", async () => {
    const before = print();
    await driver()
      .read("SELECT 1) ; DELETE FROM products; SELECT (1", [], O)
      .catch(() => {});
    expect(print()).toBe(before);
  });

  it("looking at everything does not change the file, also with a write-ahead log", async () => {
    await exec(
      "PRAGMA journal_mode = WAL; INSERT INTO categories (name) VALUES ('Cocoa')",
    );
    const before = print();
    const d = driver();
    await d.tables();
    await d.table({ name: "PRODUCTS" });
    await d.foreignKeys();
    expect(
      (await d.read("SELECT count(*) AS n FROM categories", [], O)).rows,
    ).toEqual([[3]]);
    expect(print()).toBe(before);
  });

  it("knows tables, views, columns, keys and indexes", async () => {
    const d = driver();
    expect(
      (await d.tables()).map((t) => [t.name, t.kind, t.columns, t.count]),
    ).toEqual([
      ["categories", "table", 2, { n: 2, exact: true }],
      ["cheap", "view", 5, undefined],
      ["products", "table", 5, { n: 100, exact: true }],
    ]);
    const t = (await d.table({ name: "products" }))!;
    expect(t.fields.map((f) => [f.name, f.type, f.nullable, f.key])).toEqual([
      ["id", "INTEGER", false, 1],
      ["category_id", "INT", true, undefined],
      ["name", "TEXT", true, undefined],
      ["price", "REAL", true, undefined],
      ["raw", "BLOB", true, undefined],
    ]);
    expect(t.foreignKeys[0]).toMatchObject({
      columns: ["category_id"],
      to: { name: "categories" },
      references: ["id"],
      onDelete: "CASCADE",
    });
    expect((await d.table({ name: "categories" }))!.referencedBy).toHaveLength(
      1,
    );
    expect(t.indexes).toEqual([
      { name: "by_category", columns: "(category_id)", unique: false },
    ]);
    expect(t.checks[0]).toContain("price >= 0");
    expect(await d.table({ name: "nope" })).toBeUndefined();
  });

  const ENDLESS =
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT max(i) FROM n";
  it("a query without an end is ended by the time limit or by the user", async () => {
    expect(
      (await fails(driver().read(ENDLESS, [], { ...O, timeoutMs: 200 }))).why,
    ).toBe("timeout");
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 100);
    expect(
      (await fails(driver().read(ENDLESS, [], { ...O, signal: abort.signal })))
        .why,
    ).toBe("cancelled");
  });

  it("a file somebody writes to is waited for, then said", async () => {
    const other = new sqlite3.Database(file);
    await new Promise((r) => other.exec("BEGIN EXCLUSIVE", r));
    const e = await fails(
      driver().write([{ sql: "DELETE FROM products", values: [] }], {
        timeoutMs: 10_000,
      }),
    );
    expect([e.why, e.message]).toEqual([
      "locked",
      expect.stringContaining("another program"),
    ]);
    await new Promise((r) => other.close(r));
  }, 15_000);

  it("a write is all or nothing, keys are checked, and too many rows are taken back", async () => {
    const d = driver();
    const before = print();
    const w = (sql: string, values: unknown[] = [], most?: number) => ({
      sql,
      values,
      most,
    });
    const o = { timeoutMs: 5000 };
    expect(
      (
        await fails(
          d.write(
            [
              w("INSERT INTO categories (name) VALUES (?1)", ["Cocoa"]),
              w("INSERT INTO categories (name) VALUES (?1)", ["Tea"]),
            ],
            o,
          ),
        )
      ).why,
    ).toBe("constraint");
    expect(
      (
        await fails(
          d.write([w("INSERT INTO products (category_id) VALUES (99)")], o),
        )
      ).why,
    ).toBe("constraint");
    expect(
      (await fails(d.write([w("UPDATE products SET price = 1", [], 5)], o)))
        .message,
    ).toContain("Everything was taken back");
    expect(print()).toBe(before);
    const ok = await d.write(
      [
        w("INSERT INTO categories (name) VALUES (?1) RETURNING id, name", [
          "Cocoa",
        ]),
        w("UPDATE products SET price = 1 WHERE id <= ?1", [3], 3),
        w("CREATE TABLE t (a)"),
      ],
      o,
    );
    expect(ok).toMatchObject({
      affected: [1, 3, undefined],
      returned: { rows: [[3, "Cocoa"]] },
    });
  });

  it("counts what a write is about without doing it", async () => {
    const before = print();
    expect(
      await driver().impact(
        "UPDATE products SET price = ?1 WHERE id > ?2 AND name <> '?1'",
        [1, 90],
        { table: '"products"', where: "id > ?2 AND name <> '?1'" },
      ),
    ).toEqual({ rows: 10, exact: true });
    expect(
      (await fails(driver().impact("DELETE FROM nope", [], undefined))).why,
    ).toBe("missing");
    expect(print()).toBe(before);
  });

  it("columns called like numbers stay in their order", async () => {
    const r = await driver().read(
      `SELECT 'x' AS name, 1 AS "2026", 2 AS "2025", ? AS v`,
      [3],
      O,
    );
    expect([r.columns.map((c) => c.name), r.rows]).toEqual([
      ["name", "2026", "2025", "v"],
      [["x", 1, 2, 3]],
    ]);
  });

  it("a stop right at the beginning is not lost", async () => {
    for (const ms of [0, 1, 2, 5, 10, 20]) {
      const abort = new AbortController();
      const began = Date.now();
      const p = fails(
        driver().read(ENDLESS, [], {
          ...O,
          timeoutMs: 20_000,
          signal: abort.signal,
        }),
      );
      setTimeout(() => abort.abort(), ms);
      expect((await p).why).toBe("cancelled");
      expect(Date.now() - began).toBeLessThan(3000);
    }
  }, 30_000);
});
