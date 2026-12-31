import { describe, expect, it } from "vitest";
import {
  isRead,
  oneStatement,
  reachesOut,
  verbOf,
  withParams,
  writeFacts,
} from "./sql";
import type { DatabaseKind } from "./types";

const one = (sql: string, db: DatabaseKind = "postgres") =>
  oneStatement(sql, db);
const facts = (sql: string, db: DatabaseKind = "postgres") =>
  writeFacts(one(sql, db), db);

describe("statements", () => {
  it("a semicolon in a string, a name or a comment is none", () => {
    expect(one(`SELECT 'a;b', "x;y" -- c;d\n/* e; /* f; */ */ ;  `).text).toBe(
      `SELECT 'a;b', "x;y"`,
    );
    expect(one("SELECT $x$ ; ' $x$, E'\\';'").text).toContain("$x$ ; ' $x$");
    expect(one("SELECT [a;b], `c;d`", "sqlite").text).toContain("[a;b]");
    expect(() => one("SELECT 1; DELETE FROM a")).toThrow("this has 2");
    expect(() => one(" ;; -- nothing")).toThrow("empty");
    expect(() => one("SELECT 'a")).toThrow("ends inside a string");
    expect(() => one("SELECT 1 /* a")).toThrow("inside a comment");
  });

  it("knows what reads, also behind WITH and brackets", () => {
    const verb = (s: string) => verbOf(one(s));
    expect(verb("(SELECT 1) UNION (SELECT 2)")).toBe("select");
    expect(verb("WITH a AS (DELETE FROM x RETURNING *) SELECT * FROM a")).toBe(
      "select",
    );
    expect(verb("WITH a AS (SELECT 1) DELETE FROM x")).toBe("delete");
    expect(isRead(one("VALUES (1)"))).toBe(true);
    for (const s of [
      "COPY a TO '/x'",
      "SET x = 1",
      "DO $$ BEGIN END $$",
      "VACUUM",
    ])
      expect(isRead(one(s))).toBe(false);
    expect(isRead(one("ATTACH 'x' AS y", "sqlite"))).toBe(false);
  });

  it("functions that reach out of the transaction are noticed", () => {
    expect(reachesOut(one("SELECT pg_terminate_backend(1)"))).toBe(
      "pg_terminate_backend",
    );
    expect(reachesOut(one(`SELECT "pg_read_file"('x')`))).toBe("pg_read_file");
    expect(reachesOut(one("SELECT dblink_exec('a','b')"))).toBeTruthy();
    expect(
      reachesOut(one("SELECT 'pg_read_file(1)', dblink FROM t")),
    ).toBeUndefined();
  });
});

describe("parameters", () => {
  const go = (sql: string, given: unknown, db: DatabaseKind = "postgres") =>
    withParams(one(sql, db), given, db);
  it("however they are written, they come in the form of the database", () => {
    expect(go("a = ? AND b = ? AND c = '?'", [1, "x"])).toEqual({
      text: "a = $1 AND b = $2 AND c = '?'",
      values: [1, "x"],
    });
    expect(go("a = $2 OR b = $1 OR c = $2", [1, 2], "sqlite")).toEqual({
      text: "a = ?1 OR b = ?2 OR c = ?1",
      values: [2, 1],
    });
    expect(go("a = :x AND b = @y AND d::date = :x", { x: 1, y: null })).toEqual(
      { text: "a = $1 AND b = $2 AND d::date = $1", values: [1, null] },
    );
    expect(go("tags = ?", [["a", 1]], "sqlite").values).toEqual(['["a",1]']);
    // an operator of jsonb
    expect(go("info ? 'a'", undefined).text).toBe("info ? 'a'");
  });
  it("too few, too many or missing ones are said before anything runs", () => {
    expect(() => go("a = $2", [1])).toThrow(
      "uses parameter 2, but params has 1",
    );
    expect(() => go("a = 1", [1])).toThrow(
      "params has 1 values, the SQL uses 0",
    );
    expect(() => go("a = :x", { y: 1 })).toThrow("no value for :x");
  });
});

describe("what a write does", () => {
  it.each([
    [
      "INSERT INTO shop.categories (name) VALUES ($1)",
      "Insert into",
      "shop.categories",
      0,
    ],
    ["INSERT OR IGNORE INTO Items VALUES (1)", "Insert into", "Items", 0],
    [
      "UPDATE only products SET a = (SELECT 1 WHERE true)",
      "Update",
      "products",
      1,
    ],
    ["UPDATE products SET a = 1 WHERE id = 2", "Update", "products", 0],
    ['DELETE FROM "Order Items" WHERE id = 1', "Delete from", "Order Items", 0],
    [
      "WITH x AS (SELECT 1 AS id) DELETE FROM a WHERE id IN (SELECT id FROM x)",
      "Delete from",
      "a",
      0,
    ],
    ["DROP TABLE IF EXISTS a CASCADE", "Drop table", "a", 2],
    ["CREATE TABLE IF NOT EXISTS b (id int)", "Create table", "b", 0],
    ["CREATE UNIQUE INDEX i ON shop.b (id)", "Create index", "shop.b", 0],
    ["ALTER TABLE b DROP COLUMN c", "Alter table", "b", 1],
    ["TRUNCATE TABLE b", "Empty", "b", 1],
  ])("%s", (sql, action, table, warnings) => {
    const f = facts(sql, /OR IGNORE/.test(sql) ? "sqlite" : "postgres");
    expect(f.action).toBe(action);
    expect([f.target.schema, f.target.name].filter(Boolean).join(".")).toBe(
      table,
    );
    expect(f.warnings).toHaveLength(warnings);
  });
  it("counts only what is simple", () => {
    expect(facts("DELETE FROM a WHERE b = $1 AND c = 'where'")).toMatchObject({
      simple: true,
      where: "b = $1 AND c = 'where'",
    });
    expect(facts("UPDATE a SET x = y.x FROM y WHERE a.id = y.id").simple).toBe(
      false,
    );
  });
  it.each([
    "COMMIT",
    "BEGIN",
    "ROLLBACK",
    "COPY a FROM PROGRAM 'x'",
    "DO $$ $$",
    "GRANT ALL ON a TO b",
    "CREATE ROLE x",
    "CREATE EXTENSION x",
    "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS ''",
    "DROP DATABASE x",
    "ALTER SYSTEM SET a = 1",
    "CALL p()",
    "VACUUM",
    "SET a = 1",
    "PRAGMA user_version = 1",
    "ATTACH 'x' AS y",
    "CREATE INDEX CONCURRENTLY i ON a (b)",
    "CREATE TRIGGER t",
    "SELECT 1",
  ])("%s is not done", (sql) => {
    expect(() => facts(sql)).toThrow();
  });
});
