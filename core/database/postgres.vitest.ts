import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DatabaseError, ReadOptions } from "./driver";
import { connectPostgres } from "./postgres";
import { hasPostgres, startPostgres, TestServer } from "./testServer";
import type { DatabaseProfile } from "./types";

/** On a real server that is made for this file. Without PostgreSQL on the machine it is left out. */
describe.skipIf(!hasPostgres)("PostgreSQL", () => {
  let server: TestServer;
  let owner: ReturnType<typeof connectPostgres>;
  let reader: ReturnType<typeof connectPostgres>;
  const profile = (o: Partial<DatabaseProfile> = {}): DatabaseProfile => ({
    id: "t",
    name: "t",
    kind: "postgres",
    access: "write",
    host: "127.0.0.1",
    port: server.port,
    database: "postgres",
    user: "owner",
    ...o,
  });
  const O: ReadOptions = { limit: 50, timeoutMs: 5000, maxChars: 50_000 };
  const make = (...sql: string[]) =>
    owner.write(
      sql.map((s) => ({ sql: s, values: [] })),
      { timeoutMs: 20_000 },
    );
  const fails = (p: Promise<unknown>) =>
    p.then(
      () => {
        throw new Error("it did not fail");
      },
      (e) => e as DatabaseError,
    );

  beforeAll(async () => {
    server = await startPostgres();
    owner = connectPostgres(profile(), server.password, { concurrent: 3 });
    await make(
      "CREATE SCHEMA shop",
      "CREATE TABLE shop.categories (id serial PRIMARY KEY, name text NOT NULL UNIQUE)",
      "CREATE TABLE shop.products (id serial PRIMARY KEY, category_id int NOT NULL REFERENCES shop.categories ON DELETE CASCADE, name text NOT NULL, price numeric(12,2) CHECK (price >= 0), tags text[], made date, raw bytea, info jsonb, big bigint, ok boolean DEFAULT true)",
      "CREATE INDEX products_by_category ON shop.products (category_id)",
      "COMMENT ON TABLE shop.products IS 'What we sell'",
      "INSERT INTO shop.categories (name) VALUES ('Tea'), ('Coffee')",
      `INSERT INTO shop.products (category_id, name, price, tags, made, raw, info, big)
       SELECT 1 + g % 2, 'P' || g, g + 0.10, ARRAY['a','b'], DATE '2026-01-01' + g, '\\x0102', '{"a": 1}', 9007199254740993 FROM generate_series(1, 500) g`,
      `CREATE ROLE reader LOGIN PASSWORD '${server.password}'`,
      "GRANT USAGE ON SCHEMA shop TO reader",
      "GRANT SELECT ON shop.categories TO reader",
    );
    reader = connectPostgres(profile({ user: "reader" }), server.password, {
      concurrent: 1,
    });
  }, 60_000);
  afterAll(async () => {
    await owner?.close();
    await reader?.close();
    server?.stop();
  });

  it("says who and where one is", async () => {
    expect(await owner.hello(5000)).toMatch(
      /^PostgreSQL \d+.*, database postgres, user owner \(superuser\)$/,
    );
  });

  it("a wrong password, database, port or address is told apart, and no password is shown", async () => {
    const wrong = connectPostgres(profile(), "hunter22", { concurrent: 1 });
    const e = await fails(wrong.hello(3000));
    expect(e.why).toBe("login");
    expect(e.message).toContain("Settings");
    expect(e.message).not.toContain("hunter22");
    const none = connectPostgres(profile(), undefined, { concurrent: 1 });
    process.env.PGPASSWORD = server.password;
    try {
      // what lies around in the environment is not used without a word
      const e = await fails(none.hello(3000));
      expect(e.why).toBe("login");
      expect(e.message).toMatch(/wants a password, and none is stored for/);
    } finally {
      delete process.env.PGPASSWORD;
    }
    for (const [p, text] of [
      [{ database: "nope" }, /"nope" does not exist/],
      [{ port: 1 }, /No connection to 127\.0\.0\.1:1/],
      [{ ssl: "require" }, /SSL/],
    ] as const) {
      const d = connectPostgres(profile(p), server.password, { concurrent: 1 });
      const err = await fails(d.hello(3000));
      expect(err.why).toBe("connection");
      expect(err.message).toMatch(text);
      await d.close();
    }
  });

  it("values come as the database writes them", async () => {
    const r = await owner.read(
      "SELECT id, name, price, tags, made, raw, info, big, ok, null AS nothing FROM shop.products WHERE id = $1",
      [7],
      O,
    );
    expect(r.rows).toEqual([
      [
        7,
        "P7",
        "7.10",
        "{a,b}",
        "2026-01-08",
        "<2 bytes>",
        '{"a": 1}',
        "9007199254740993",
        true,
        null,
      ],
    ]);
    expect(r.columns.slice(0, 5)).toEqual([
      { name: "id", type: "integer" },
      { name: "name", type: "text" },
      { name: "price", type: "numeric" },
      { name: "tags", type: "text[]" },
      { name: "made", type: "date" },
    ]);
    expect(r.more).toBe(false);
  });

  it("pages, and says when there is more or when it got too big", async () => {
    const q = "SELECT id FROM shop.products ORDER BY id";
    const one = await owner.read(q, [], { ...O, limit: 3 });
    expect([one.rows.flat(), one.more]).toEqual([[1, 2, 3], true]);
    const two = await owner.read(q, [], { ...O, limit: 300, offset: 3 });
    expect([two.rows.length, two.rows[0][0], two.more]).toEqual([300, 4, true]);
    const end = await owner.read(q, [], { ...O, limit: 3, offset: 498 });
    expect([end.rows.flat(), end.more]).toEqual([[499, 500], false]);
    const big = await owner.read(
      "SELECT repeat('x', 1000) FROM generate_series(1, 100)",
      [],
      { ...O, limit: 100, maxChars: 5000 },
    );
    expect(big).toMatchObject({ more: true, tooBig: true });
    expect(big.rows).toHaveLength(5);
    const empty = await owner.read(`${q} LIMIT 0`, [], O);
    expect([empty.rows, empty.columns]).toEqual([
      [],
      [{ name: "id", type: "integer" }],
    ]);
  });

  it.each([
    [
      "an insert",
      "INSERT INTO shop.categories (name) VALUES ('x') RETURNING id",
    ],
    [
      "a change behind WITH",
      "WITH d AS (DELETE FROM shop.products RETURNING id) SELECT * FROM d",
    ],
    ["a function that writes", "SELECT nextval('shop.categories_id_seq')"],
    [
      "setting the transaction to write",
      "SELECT set_config('transaction_read_only', 'off', false)",
    ],
    ["a second statement", "SELECT 1; DELETE FROM shop.products"],
    ["ending the transaction", "SELECT 1; COMMIT; DELETE FROM shop.products"],
  ])("reading refuses %s by itself", async (_, sql) => {
    await fails(owner.read(sql, [], O));
    const left = await owner.read(
      "SELECT count(*)::int FROM shop.products",
      [],
      O,
    );
    expect(left.rows).toEqual([[500]]);
  });

  it("the rights of the account hold", async () => {
    expect(
      (await reader.read("SELECT name FROM shop.categories ORDER BY 1", [], O))
        .rows,
    ).toEqual([["Coffee"], ["Tea"]]);
    const e = await fails(reader.read("SELECT * FROM shop.products", [], O));
    expect([e.why, e.message]).toEqual([
      "refused",
      expect.stringContaining("permission denied for table products"),
    ]);
  });

  it("a query that takes too long is ended, and the connection goes on", async () => {
    const e = await fails(
      reader.read("SELECT pg_sleep(20)", [], { ...O, timeoutMs: 300 }),
    );
    expect(e.why).toBe("timeout");
    expect((await reader.read("SELECT 1", [], O)).rows).toEqual([[1]]);
  });

  it("a query that is cancelled ends on the server too", async () => {
    const abort = new AbortController();
    const began = Date.now();
    const p = fails(
      reader.read("SELECT pg_sleep(20) /* mine */", [], {
        ...O,
        timeoutMs: 30_000,
        signal: abort.signal,
      }),
    );
    setTimeout(() => abort.abort(), 300);
    expect((await p).why).toBe("cancelled");
    expect(Date.now() - began).toBeLessThan(5000);
    const left = await owner.read(
      "SELECT count(*)::int FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%mine%' AND pid <> pg_backend_pid()",
      [],
      O,
    );
    expect(left.rows).toEqual([[0]]);
    expect((await reader.read("SELECT 2", [], O)).rows).toEqual([[2]]);
  });

  it("a stop at any moment ends that query and not the next one", async () => {
    for (const ms of [0, 1, 2, 4, 8, 15, 30]) {
      const abort = new AbortController();
      const p = fails(
        reader.read("SELECT pg_sleep(20)", [], {
          ...O,
          timeoutMs: 30_000,
          signal: abort.signal,
        }),
      );
      setTimeout(() => abort.abort(), ms);
      expect((await p).why).toBe("cancelled");
      // the same connection: there is only one
      expect(
        (await reader.read("SELECT pg_sleep(0.05), 3", [], O)).rows[0][1],
      ).toBe(3);
    }
  }, 30_000);

  it("missing tables and wrong SQL are told apart", async () => {
    expect(
      (await fails(owner.read("SELECT * FROM shop.nope", [], O))).why,
    ).toBe("missing");
    expect((await fails(owner.read("SELEC 1", [], O))).why).toBe("syntax");
    expect(
      (await fails(owner.read("SELECT price + name FROM shop.products", [], O)))
        .message,
    ).toMatch(/operator does not exist/);
  });

  it("knows schemas, tables, columns, keys, indexes and checks", async () => {
    expect(await owner.schemas()).toEqual(
      expect.arrayContaining([{ name: "shop", tables: 2 }]),
    );
    const tables = await owner.tables("shop");
    expect(tables.map((t) => [t.name, t.columns, t.kind, t.comment])).toEqual([
      ["categories", 2, "table", undefined],
      ["products", 10, "table", "What we sell"],
    ]);
    // nobody has counted yet: nothing is said, not zero
    expect(tables[1].count).toBeUndefined();
    await owner.write([{ sql: "ANALYZE shop.products", values: [] }], {
      timeoutMs: 5000,
    });
    expect((await owner.tables("shop"))[1].count).toEqual({
      n: 500,
      exact: false,
    });
    const t = (await owner.table({ name: "products" }))!;
    expect(t.fields[0]).toMatchObject({
      name: "id",
      type: "integer",
      nullable: false,
      key: 1,
    });
    expect(t.fields[3]).toMatchObject({
      name: "price",
      type: "numeric(12,2)",
      nullable: true,
    });
    expect(t.fields.at(-1)).toMatchObject({ name: "ok", default: "true" });
    expect(t.foreignKeys).toEqual([
      {
        from: { schema: "shop", name: "products" },
        columns: ["category_id"],
        to: { schema: "shop", name: "categories" },
        references: ["id"],
        onDelete: "CASCADE",
      },
    ]);
    expect(
      (await owner.table({ schema: "shop", name: "categories" }))!.referencedBy,
    ).toHaveLength(1);
    expect(t.indexes.map((i) => [i.name, i.columns, i.unique, i.note])).toEqual(
      [
        ["products_pkey", "btree (id)", true, "primary key"],
        ["products_by_category", "btree (category_id)", false, undefined],
      ],
    );
    expect(t.checks[0]).toContain("price >= ");
    expect(await owner.table({ name: "nope" })).toBeUndefined();
    expect(await owner.databases()).toContain("postgres");
  });

  it("explains, and only ANALYZE runs it", async () => {
    expect(
      await owner.explain(
        "SELECT * FROM shop.products WHERE id = $1",
        [1],
        false,
        O,
      ),
    ).toMatch(/Index Scan|Seq Scan/);
    expect(
      await owner.explain("SELECT count(*) FROM shop.products", [], true, O),
    ).toContain("actual time");
    await fails(owner.explain("DELETE FROM shop.products", [], true, O));
  });

  it("the impact of a write is estimated without doing it", async () => {
    expect(
      await owner.impact(
        "DELETE FROM shop.products WHERE category_id = $1",
        [1],
        undefined,
      ),
    ).toEqual({ rows: 250, exact: false });
    expect(
      await owner.impact(
        "INSERT INTO shop.categories (name) VALUES ($1)",
        ["x"],
        undefined,
      ),
    ).toEqual({ rows: 1, exact: false });
    expect(
      (await fails(owner.impact("DELETE FROM shop.nope", [], undefined))).why,
    ).toBe("missing");
    expect(
      (await owner.read("SELECT count(*)::int FROM shop.products", [], O)).rows,
    ).toEqual([[500]]);
  });

  it("a write is all or nothing", async () => {
    const e = await fails(
      owner.write(
        [
          {
            sql: "INSERT INTO shop.categories (name) VALUES ($1)",
            values: ["Cocoa"],
          },
          {
            sql: "INSERT INTO shop.categories (name) VALUES ($1)",
            values: ["Tea"],
          },
        ],
        { timeoutMs: 5000 },
      ),
    );
    expect(e.why).toBe("constraint");
    const names = "SELECT name FROM shop.categories ORDER BY id";
    expect((await owner.read(names, [], O)).rows.flat()).toEqual([
      "Tea",
      "Coffee",
    ]);
    const many = await fails(
      owner.write(
        [{ sql: "UPDATE shop.products SET price = 0", values: [], most: 3 }],
        { timeoutMs: 5000 },
      ),
    );
    expect(many.message).toContain("Everything was taken back");
    const ok = await owner.write(
      [
        {
          sql: "INSERT INTO shop.categories (name) VALUES ($1) RETURNING id, name",
          values: ["Cocoa"],
        },
      ],
      { timeoutMs: 5000 },
    );
    expect(ok.affected).toEqual([1]);
    expect(ok.returned?.rows[0][1]).toBe("Cocoa");
    expect((await owner.read(names, [], O)).rows.flat()).toEqual([
      "Tea",
      "Coffee",
      "Cocoa",
    ]);
  });

  it("a lost connection is said, and the next query gets a new one", async () => {
    const p = fails(
      reader.read("SELECT pg_sleep(10)", [], { ...O, timeoutMs: 20_000 }),
    );
    await new Promise((r) => setTimeout(r, 300));
    server.restart();
    expect((await p).why).toBe("connection");
    expect((await reader.read("SELECT 3", [], O)).rows).toEqual([[3]]);
  }, 30_000);
});
