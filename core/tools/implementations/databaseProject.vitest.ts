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

import { DatabaseManager } from "../../database/manager";
import * as P from "../../database/project/testProjects";
import { projectIde } from "../../database/testIde";
import {
  hasPostgres,
  startPostgres,
  TestServer,
} from "../../database/testServer";
import { SHOP } from "../../database/testShop";
import { setLimits } from "../../database/store";
import type { DatabaseProfile } from "../../database/types";
import { dbInspectImpl, dbQueryImpl } from "./database";
import { dbProjectImpl, dbSchematicImpl } from "./databaseProject";

const m = DatabaseManager.getInstance();
let pg: TestServer | undefined;
const dirs: string[] = [];
beforeAll(async () => {
  setLimits({ connections: 20 });
  if (hasPostgres) pg = await startPostgres();
}, 120_000);
afterAll(() => {
  pg?.stop();
  dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
});

/** A project of its own with a database of its own. */
async function world(
  kind: "postgres" | "sqlite",
  files: P.Files,
  sql: string[],
) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "world-")));
  dirs.push(dir);
  P.writeFiles(dir, files);
  const { ide } = projectIde(dir);
  const n = `w${dirs.length}`;
  let p: Omit<DatabaseProfile, "id">;
  if (kind === "postgres") {
    pg!.create(n);
    p = {
      name: n,
      kind,
      host: "127.0.0.1",
      port: pg!.port,
      database: n,
      user: "owner",
      ssl: "off",
      access: "write",
    };
  } else {
    fs.writeFileSync(path.join(dir, "x.db"), "");
    p = { name: n, kind, file: path.join(dir, "x.db"), access: "write" };
  }
  const saved = await m.save(
    ide,
    p,
    kind === "postgres" ? pg!.password : undefined,
  );
  const c = await m.connect(ide, saved.id);
  await c.driver.write(
    sql.map((s) => ({ sql: s, values: [] })),
    { timeoutMs: 20_000 },
  );
  const extras: any = {
    ide,
    toolCallId: "t",
    config: {
      tools: [],
      selectedModelByRole: { chat: { contextLength: 65536 } },
    },
  };
  const run = (tool: typeof dbProjectImpl) => async (args: any) => {
    // each world is asked by its name: the active one is that of the last test
    try {
      return (await tool({ connection: n, ...args }, extras))[0].content;
    } catch (e) {
      return `ERROR ${(e as Error).message}`;
    }
  };
  return {
    dir,
    name: n,
    c,
    ide,
    project: run(dbProjectImpl),
    schematic: run(dbSchematicImpl),
    inspect: run(dbInspectImpl),
    query: run(dbQueryImpl),
  };
}
type World = Awaited<ReturnType<typeof world>>;

const BOTH = [["sqlite"], ["postgres"]] as const;
describe.each(BOTH)("what the project says about a database (%s)", (kind) => {
  const pgOnly = kind === "postgres";
  describe.skipIf(pgOnly && !hasPostgres)(kind, () => {
    let w: World;
    beforeAll(async () => {
      w = await world(kind, P.TYPEORM, P.LEGACY);
    });

    it("maps tables to models with the place in the source", async () => {
      const t = await w.project({ what: "map" });
      expect(t).toContain(pgOnly ? "PostgreSQL." : "SQLite.");
      expect(t).toMatch(
        /^usr_acc ↔ UserAccount \(TypeORM, src\/entities\/user-account\.entity\.ts:6\) VERIFIED$/m,
      );
      expect(t).toMatch(/^ord_hdr ↔ Order .* VERIFIED$/m);
      // it is not made up
      expect(t).toMatch(/^old_stats ↔ nothing found UNKNOWN$/m);
    });
    it("explains one table: its model, columns, relations, users and tests", async () => {
      for (const table of ["ord_hdr", "Order", "ORD_HDR"]) {
        const t = await w.project({ what: "table", table });
        expect(t).toMatch(/total_amount .* ↔ Order\.total VERIFIED/);
        expect(t).toMatch(/user_id .* ↔ Order\.user → UserAccount VERIFIED/);
        expect(t).toMatch(
          /ord_hdr\.user_id → usr_acc\.id: foreign key and application agree/,
        );
        expect(t).toContain(
          "src/orders/orders.service.ts (SELECT in line 6, uses Order)",
        );
        expect(t).toContain("Tests: src/orders/orders.service.spec.ts");
      }
      expect(await w.project({ what: "table", table: "orderz" })).toMatch(
        /ERROR There is no table or model orderz/,
      );
      expect(await w.project({ what: "table" })).toMatch(/`table` is missing/);
    });
    it("keeps what the database enforces apart from what only the application says", async () => {
      const t = await w.project({ what: "relations" });
      expect(t).toMatch(
        /Only in the application[^\n]*\n  ord_item\.prod_id → prod_ref\.id: .*OrderItem\.product.* STRONG — no foreign key/,
      );
      expect(t).not.toContain("Only in the database");
    });
    it("gives only the tables that a question needs, with the dialect and the joins", async () => {
      const t = await w.schematic({
        task: "Show monthly sales by product category",
      });
      expect(t).toMatch(
        pgOnly ? /DIALECT: PostgreSQL \d+/ : /DIALECT: SQLite 3/,
      );
      expect(t).toContain(
        pgOnly ? "date_trunc('month', x)" : "strftime('%Y-%m', x)",
      );
      expect([...t.matchAll(/^TABLE (\w+)/gm)].map((x) => x[1]).sort()).toEqual(
        ["ord_hdr", "ord_item", "prod_ref"],
      );
      expect(t).toContain(
        "ord_item.prod_id = prod_ref.id   [STRONG: OrderItem.product in the application, no foreign key]",
      );
      expect(t).toContain(
        "ord_item.order_id = ord_hdr.id   [VERIFIED: foreign key, OrderItem.order]",
      );
      expect(t).toContain("SOURCE: src/entities/product.entity.ts:5");
      expect(t).toContain("2 other tables were left out");
      expect(t.length / 4).toBeLessThan(700);
    });
    it("finds the way between two tables, by the names of the project as well", async () => {
      const t = await w.schematic({ from: "UserAccount", to: "Product" });
      expect(t).toContain("usr_acc → ord_hdr → ord_item → prod_ref [STRONG]");
      expect(t).toContain("one row of usr_acc can have many of ord_hdr");
      expect(await w.schematic({ from: "usr_acc", to: "old_stats" })).toContain(
        "No way from usr_acc to old_stats",
      );
    });
    it("says when nothing fits instead of guessing", async () => {
      expect(await w.schematic({ task: "which warehouse is empty" })).toMatch(
        /No table of \w+ fits this.*Tables: /,
      );
    });
    it("does not call a table unused", async () => {
      const t = await w.project({ what: "unused" });
      expect(t).toMatch(/^  old_stats: /m);
      expect(t).toContain("which this cannot prove");
      expect(t).not.toMatch(/^  ord_hdr/m);
      if (pgOnly)
        expect(t).toMatch(/the server counts \d+ reads and \d+ changed rows/);
    });
    it("finds what is really different, and only that", async () => {
      expect(await w.project({ what: "drift" })).not.toContain(
        "Confirmed difference",
      );
      const alter = (sql: string) =>
        w.c.driver.write([{ sql, values: [] }], { timeoutMs: 5000 });
      await alter(
        "ALTER TABLE ord_hdr RENAME COLUMN total_amount TO total_sum",
      );
      await alter("ALTER TABLE usr_acc ADD COLUMN locale TEXT");
      await alter("DROP TABLE prod_ref");
      await alter(
        "CREATE TABLE products_new (id INTEGER PRIMARY KEY, sku INTEGER NOT NULL, title TEXT NOT NULL, category TEXT)",
      );
      const { forgetStructure } = await import("../../database/project/load");
      forgetStructure(w.c);
      const t = await w.project({ what: "drift" });
      const [confirmed, rest] = t.split("Application mapping difference");
      expect(confirmed).toMatch(
        /Order\.total: ord_hdr has no column total_amount \[src\/entities\/order\.entity\.ts:\d+\]\. The database has total_sum, which the model has not: renamed\?/,
      );
      expect(confirmed).toMatch(
        /Table prod_ref of Product does not exist .*Perhaps it is products_new/,
      );
      expect(rest).toMatch(
        /usr_acc\.locale \(TEXT\) has no field in UserAccount/i,
      );
      expect(rest).toMatch(
        /ord_hdr\.total_sum .* has no field in Order; it is NOT NULL without a default/,
      );
      expect(await w.project({ what: "map" })).toMatch(
        /ord_hdr ↔ Order .* VERIFIED, 1 column differs/,
      );
      expect(await w.project({ what: "map" })).toMatch(
        /Product \(.*\): prod_ref is not in the database; perhaps products_new \[INFERRED/,
      );
      expect(await w.project({ what: "map", table: "Order" })).toMatch(
        /\(missing\) Order\.total CONFLICT/,
      );
      expect(await w.project({ what: "table", table: "Product" })).toMatch(
        /ERROR Product is a model .* its table prod_ref is not in the database/,
      );
    });
  });

  describe.skipIf(pgOnly && !hasPostgres)(`${kind}, harder`, () => {
    it("a project without an ORM: types, SQL in the source and SQL files", async () => {
      const w = await world(kind, P.RAW, SHOP);
      const t = await w.project({ what: "map" });
      // the type is in the file that reads the table
      expect(t).toMatch(/^orders ↔ Order \(type, src\/orders\.ts:2\) STRONG$/m);
      expect(t).toMatch(
        /^customers ↔ Customer \(type, src\/types\.ts:1\) INFERRED$/m,
      );
      // it has the name, but other fields
      expect(t).toMatch(/^reviews ↔ nothing found UNKNOWN$/m);
      expect(t).toMatch(
        /^products ↔ no model; made in sql\/001_init\.sql:\d+ UNKNOWN$/m,
      );
      const d = await w.project({ what: "drift" });
      expect(d).toMatch(/Which SQL migrations were run is not known/);
      expect(d).toMatch(
        /Possibly outdated migration[^]*products has no column weight_kg, which the migrations add \[sql\/002_coupon\.sql:2\]/,
      );
      expect(d).toMatch(
        /Table order_items exists, but no migration that was read makes it/,
      );
      expect(d).not.toMatch(/orders\.coupon/);
      const s = await w.schematic({ task: "revenue per customer country" });
      expect([...s.matchAll(/^TABLE (\w+)/gm)].map((x) => x[1]).sort()).toEqual(
        expect.arrayContaining(["customers", "orders"]),
      );
      expect(s).not.toMatch(/^TABLE reviews/m);
      expect(s).toMatch(/password_hash\s+TEXT \(values are hidden\)/);
    });
    it("several ways to join are all shown, and none is chosen", async () => {
      const w = await world(kind, {}, [
        "CREATE TABLE addresses (id INTEGER PRIMARY KEY, city TEXT)",
        "CREATE TABLE orders (id INTEGER PRIMARY KEY, billing_address_id INTEGER REFERENCES addresses(id), shipping_address_id INTEGER REFERENCES addresses(id))",
        "CREATE TABLE staff (id INTEGER PRIMARY KEY, address_id INTEGER, boss_id INTEGER REFERENCES staff(id))",
      ]);
      const t = await w.schematic({ from: "orders", to: "addresses" });
      expect(t).toContain("AMBIGUOUS: there are 2 ways");
      expect(t).toContain("orders.billing_address_id = addresses.id");
      expect(t).toContain("orders.shipping_address_id = addresses.id");
      expect(
        await w.schematic({ task: "orders by city of the address" }),
      ).toContain("AMBIGUOUS, 2 ways that mean different things");
      // nothing but the name says it
      expect(await w.schematic({ from: "staff", to: "addresses" })).toMatch(
        /only guessed from names[^]*staff\.address_id = addresses\.id\s+\(only the names fit\)/,
      );
      expect(await w.schematic({ from: "staff", to: "staff" })).toContain(
        "staff.boss_id = staff.id",
      );
      // both lead to an address, and have nothing else in common
      expect(await w.schematic({ from: "staff", to: "orders" })).toContain(
        "only share a row in between",
      );
    });
    it("migrations that this database has not run explain what is missing", async () => {
      const w = await world(
        kind,
        {
          "src/migrations/1700000000001-Init.ts": `export class Init1700000000001 implements MigrationInterface {\n  async up(q) { await q.query(\`CREATE TABLE "teams" ("id" integer PRIMARY KEY, "name" text NOT NULL)\`); }\n  async down(q) { await q.query(\`DROP TABLE "teams"\`); }\n}`,
          "src/migrations/1700000000002-Size.ts": `export class Size1700000000002 implements MigrationInterface {\n  async up(q) { await q.query(\`ALTER TABLE "teams" ADD "size" integer\`); }\n}`,
          "src/team.entity.ts": `@Entity("teams")\nexport class Team {\n  @PrimaryColumn() id: number;\n  @Column("text") name: string;\n  @Column("int", { nullable: true }) size: number;\n}\n@Entity("teams")\nexport class TeamRow {\n  @PrimaryColumn() id: number;\n  @Column("int") name: number;\n}\n/** @deprecated */\n@Entity("groups")\nexport class Group { @PrimaryColumn() id: number }\n`,
        },
        [
          "CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT NOT NULL)",
          `CREATE TABLE migrations (id INTEGER PRIMARY KEY, "timestamp" BIGINT NOT NULL, name TEXT NOT NULL)`,
          "INSERT INTO migrations VALUES (1, 1700000000001, 'Init1700000000001')",
        ],
      );
      const t = await w.project({ what: "drift" });
      expect(t).toContain("TypeORM: 1 were run on this database");
      expect(t).toMatch(
        /Not run on this database \(1\):\n  src\/migrations\/1700000000002-Size\.ts/,
      );
      expect(t).toMatch(
        /Team\.size: teams has no column size .*Src\/migrations\/1700000000002-Size\.ts was not run/i,
      );
      // two models that say different things of one column
      expect(t).toMatch(
        /Several models say different things of teams: name is text in Team .* and int in TeamRow/,
      );
      expect(await w.project({ what: "map" })).toMatch(/^teams ↔ .* CONFLICT/m);
      expect(t).toMatch(
        /Group is marked as deprecated, and its table groups does not exist/,
      );
      expect(t).not.toMatch(/Table migrations/);
    });
  });
});

describe.skipIf(!hasPostgres)("PostgreSQL only", () => {
  it("the same table in several schemas", async () => {
    const w = await world(
      "postgres",
      {
        "src/a.entity.ts": `@Entity("users")\nexport class User { @PrimaryColumn() id: number; @Column() email: string }\n@Entity({ name: "users", schema: "audit" })\nexport class AuditUser { @PrimaryColumn() id: number; @Column() action: string }\n`,
      },
      [
        "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL)",
        "CREATE SCHEMA audit",
        "CREATE TABLE audit.users (id INTEGER PRIMARY KEY, action TEXT NOT NULL, email VARCHAR(20))",
      ],
    );
    const t = await w.project({ what: "map" });
    expect(t).toMatch(/^users ↔ User /m);
    expect(t).toMatch(/^audit\.users ↔ AuditUser .* VERIFIED$/m);
    expect(await w.project({ what: "map", table: "User" })).toContain(
      "users is in audit and public; the source names no schema, so public is taken",
    );
    expect(await w.project({ what: "table", table: "users" })).toMatch(
      /^PostgreSQL\. users:/,
    );
    const c = await w.inspect({
      what: "compare_schemas",
      schema: "public",
      with: "audit",
    });
    expect(c).toMatch(/email: text and character varying\(20\)/);
    expect(c).toContain("column action (text) only in audit");
    expect(
      await w.inspect({ what: "compare_schemas", with: "nowhere" }),
    ).toMatch(/ERROR .* has no tables in nowhere/);
  });
  it("views, triggers, functions, sequences, types and what depends on a table", async () => {
    const w = await world("postgres", {}, [
      "CREATE TYPE mood AS ENUM ('good', 'bad')",
      "CREATE TABLE t (id SERIAL PRIMARY KEY, m mood, n INTEGER CHECK (n > 0))",
      "CREATE TABLE u (t_id INTEGER REFERENCES t(id))",
      "CREATE VIEW v AS SELECT m, count(*) AS c FROM t GROUP BY m",
      "CREATE MATERIALIZED VIEW mv AS SELECT * FROM t",
      "CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE t SET n = n; RETURN NEW; END $$",
      "CREATE TRIGGER tr AFTER INSERT ON u FOR EACH ROW EXECUTE FUNCTION touch()",
    ]);
    expect(await w.inspect({ what: "views" })).toMatch(
      /public\.mv \[materialized\][^]*public\.v:/,
    );
    expect(await w.inspect({ what: "views", name: "v" })).toContain("GROUP BY");
    expect(await w.inspect({ what: "triggers" })).toMatch(
      /tr on public\.u: CREATE TRIGGER/,
    );
    expect(await w.inspect({ what: "functions" })).toMatch(
      /public\.touch\(\) → trigger \[function, plpgsql, can change data\]/,
    );
    expect(await w.inspect({ what: "functions", name: "touch" })).toContain(
      "UPDATE t SET n = n",
    );
    expect(await w.inspect({ what: "sequences" })).toMatch(
      /public\.t_id_seq integer: not used yet.* for t\.id/,
    );
    expect(await w.inspect({ what: "types" })).toContain(
      "public.mood enum: good, bad",
    );
    expect(await w.inspect({ what: "constraints", name: "t" })).toMatch(
      /CHECK \(n > 0\)/,
    );
    const d = await w.inspect({ what: "dependencies", table: "t" });
    expect(d).toMatch(/Is needed by \(foreign keys\):\n  public\.u/);
    expect(d).toMatch(/Views that read it:\n  public\.mv\n  public\.v/);
    expect(d).toMatch(/Functions whose text names it[^\n]*\n  public\.touch/);
    // more than that: the catalog itself, still only for reading
    expect(
      await w.query({
        sql: "SELECT count(*) FROM pg_catalog.pg_class WHERE relname = 'mv'",
      }),
    ).toContain("1");
    expect(await w.query({ sql: "DELETE FROM pg_catalog.pg_class" })).toMatch(
      /ERROR db_query only reads/,
    );
  });
});
it("the objects of SQLite", async () => {
  const w = await world("sqlite", {}, [
    "CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, n INTEGER, twice INTEGER GENERATED ALWAYS AS (n * 2) VIRTUAL)",
    "CREATE VIEW v AS SELECT n FROM t",
    "CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE t SET n = 1 WHERE id = NEW.id; END",
    "INSERT INTO t (n) VALUES (4)",
  ]);
  expect(await w.inspect({ what: "views" })).toMatch(/v: CREATE VIEW/);
  expect(await w.inspect({ what: "triggers" })).toMatch(
    /tr on t: CREATE TRIGGER/,
  );
  expect(await w.inspect({ what: "sequences" })).toContain(
    "t (AUTOINCREMENT): last 1",
  );
  expect(await w.inspect({ what: "functions" })).toContain(
    "SQLite keeps no functions",
  );
  expect(await w.inspect({ what: "constraints" })).toContain("AUTOINCREMENT");
  expect(await w.inspect({ what: "table", table: "t" })).toMatch(
    /twice INTEGER.*generated/,
  );
  expect(await w.inspect({ what: "dependencies", table: "t" })).toMatch(
    /Views that read it:\n  v[^]*Triggers:\n  tr on t/,
  );
});
