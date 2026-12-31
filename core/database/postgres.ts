import * as fs from "node:fs";

import type { Client, ClientConfig, Pool, PoolClient } from "pg";

import {
  bytesNote,
  collector,
  Connect,
  DatabaseError,
  Driver,
  ReadOptions,
  Step,
  Written,
} from "./driver";
import type {
  Cell,
  DatabaseProfile,
  ForeignKey,
  TableColumn,
  TableDetails,
  TableRef,
  TableSummary,
} from "./types";

/** Rows of one trip to the server. */
const FETCH = 200;
const SMALL_NUMBERS = new Set([21, 23, 26, 700, 701]);
const BOOL = 16;
const BYTEA = 17;

/** Everything as the server writes it, so that no date is moved and no number is rounded. */
const types = {
  getTypeParser: (oid: number) =>
    SMALL_NUMBERS.has(oid)
      ? (v: string) => {
          const n = Number(v);
          return Number.isFinite(n) ? n : v;
        }
      : oid === BOOL
        ? (v: string) => v === "t"
        : oid === BYTEA
          ? (v: string) => bytesNote(Math.max(0, (v.length - 2) / 2))
          : (v: string) => v,
};

/**
 * With the extended protocol the server takes one statement and refuses a second one. Without it pg
 * sends SQL that has no values as plain text, and "SELECT 1; COMMIT; DELETE …" leaves the transaction.
 */
const ALONE = { queryMode: "extended" } as object;

const NOT_SYSTEM = `n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_(toast|temp)'`;

export const connectPostgres: Connect = (profile, password, { concurrent }) =>
  new Postgres(profile, password, concurrent);

class Postgres implements Driver {
  private pool: Pool | undefined;
  /** Names of the types that are not in the table below, by their number. */
  private typeNames = new Map<number, string>();

  constructor(
    private profile: DatabaseProfile,
    private password: string | undefined,
    private concurrent: number,
  ) {}

  private config(timeoutMs: number): ClientConfig {
    const p = this.profile;
    return {
      host: p.host || "localhost",
      port: p.port || 5432,
      database: p.database || p.user,
      user: p.user,
      // a function: otherwise PGPASSWORD and ~/.pgpass would be used without a word
      password: () => this.password ?? "",
      ssl:
        !p.ssl || p.ssl === "off"
          ? false
          : p.ssl === "require"
            ? { rejectUnauthorized: false }
            : {
                rejectUnauthorized: true,
                ...(p.caFile && { ca: fs.readFileSync(p.caFile, "utf8") }),
              },
      connectionTimeoutMillis: timeoutMs,
      application_name: "Continue",
      types: types as any,
    };
  }

  private async pooled(): Promise<Pool> {
    if (!this.pool) {
      const { default: pg } = await import("pg");
      this.pool = new pg.Pool({
        ...this.config(10_000),
        max: this.concurrent,
        idleTimeoutMillis: 60_000,
        allowExitOnIdle: true,
      });
      // a connection that is lost while nobody uses it: the next query gets a new one
      this.pool.on("error", () => {});
    }
    return this.pool;
  }

  private async withClient<T>(
    o: { timeoutMs: number; signal?: AbortSignal; begin: string },
    run: (c: PoolClient) => Promise<T>,
  ): Promise<T> {
    if (o.signal?.aborted) throw new DatabaseError("Cancelled.", "cancelled");
    let c: PoolClient;
    try {
      c = await (await this.pooled()).connect();
    } catch (e) {
      throw this.explained(e);
    }
    let lost: Error | undefined;
    const onError = (e: Error) => (lost = e);
    c.on("error", onError);
    let gone = false;
    let ended = false;
    let asking: Promise<void> | undefined;
    const cancel = () => {
      asking ??= (async () => {
        // between two statements there is nothing to cancel: until it has ended, once more
        while (!ended && !gone) {
          if (!(await this.cancel((c as any).processID))) {
            // the server cannot be asked: at least nobody waits any more
            gone = true;
            (c as any).connection?.stream?.destroy();
          }
          for (let i = 0; i < 10 && !ended; i++)
            await new Promise((r) => setTimeout(r, 25));
        }
      })();
    };
    o.signal?.addEventListener("abort", cancel);
    if (o.signal?.aborted) cancel();
    try {
      await c.query(o.begin);
      await c.query(
        `SET LOCAL statement_timeout = ${Math.max(1, Math.round(o.timeoutMs))}`,
      );
      return await run(c);
    } catch (e) {
      // a stop in the middle of the COMMIT: what is not known is not called cancelled
      if (e instanceof DatabaseError && e.why === "connection") throw e;
      if (o.signal?.aborted) throw new DatabaseError("Cancelled.", "cancelled");
      throw this.explained(lost ?? e);
    } finally {
      ended = true;
      o.signal?.removeEventListener("abort", cancel);
      // or it would hit the next one who gets this connection
      await asking;
      if (!lost && !gone)
        // also after a COMMIT: then it does nothing
        await c.query("ROLLBACK").catch((e) => (lost = e));
      c.off("error", onError);
      c.release(!!lost || gone);
    }
  }

  /** Asks the server to end what this connection is doing; over another one, as PostgreSQL wants it. */
  private async cancel(pid: number): Promise<boolean> {
    const { default: pg } = await import("pg");
    const other: Client = new pg.Client(this.config(5000));
    other.on("error", () => {});
    try {
      await other.connect();
      await other.query("SELECT pg_cancel_backend($1)", [pid]);
      return true;
    } catch {
      return false;
    } finally {
      await other.end().catch(() => {});
    }
  }

  private read_<T>(
    o: { timeoutMs?: number; signal?: AbortSignal },
    run: (c: PoolClient) => Promise<T>,
  ): Promise<T> {
    return this.withClient(
      { timeoutMs: 15_000, ...o, begin: "BEGIN READ ONLY" },
      run,
    );
  }
  private async all(text: string, values: unknown[] = []): Promise<any[]> {
    return this.read_({}, async (c) => (await c.query({ text, values })).rows);
  }

  async hello(): Promise<string> {
    const [r] = await this.all(
      `SELECT current_setting('server_version') AS v, current_user AS u, current_database() AS d,
         (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS super`,
    );
    return `PostgreSQL ${r.v}, database ${r.d}, user ${r.u}${r.super ? " (superuser)" : ""}`;
  }

  read(sql: string, values: unknown[], o: ReadOptions) {
    return this.read_(o, async (c) => {
      const began = Date.now();
      // a cursor: the server hands over only as much as is asked for. It takes nothing but a read.
      await c.query({
        ...ALONE,
        text: `DECLARE continue_read NO SCROLL CURSOR FOR ${sql}`,
        values,
      });
      if (o.offset)
        await c.query(`MOVE FORWARD ${Math.trunc(o.offset)} IN continue_read`);
      const got = collector(o);
      let fields: { name: string; dataTypeID: number }[] = [];
      for (let left = o.limit + 1; left > 0; left -= FETCH) {
        const n = Math.min(FETCH, left);
        const r = await c.query({
          text: `FETCH FORWARD ${n} FROM continue_read`,
          rowMode: "array",
        });
        fields = r.fields;
        if (!(r.rows as Cell[][]).every((row) => got.add(row))) break;
        if (r.rows.length < n) break;
      }
      const names = await this.namesOf(
        c,
        fields.map((f) => f.dataTypeID),
      );
      return {
        columns: fields.map((f) => ({
          name: f.name,
          type: names.get(f.dataTypeID),
        })),
        rows: got.rows,
        ...got.result(),
        ms: Date.now() - began,
      };
    });
  }

  private async namesOf(c: PoolClient, oids: number[]) {
    const unknown = [...new Set(oids)].filter((o) => !this.typeNames.has(o));
    if (unknown.length > 0) {
      const { rows } = await c.query(
        "SELECT oid::int AS oid, format_type(oid, NULL) AS name FROM pg_type WHERE oid = ANY($1)",
        [unknown],
      );
      for (const r of rows) this.typeNames.set(r.oid, r.name);
    }
    return this.typeNames;
  }

  explain(
    sql: string,
    values: unknown[],
    run: boolean,
    o: Pick<ReadOptions, "timeoutMs" | "signal">,
  ) {
    return this.read_(o, async (c) => {
      const { rows } = await c.query({
        ...ALONE,
        text: `EXPLAIN ${run ? "(ANALYZE, BUFFERS) " : ""}${sql}`,
        values,
      });
      return rows.map((r) => r["QUERY PLAN"]).join("\n");
    });
  }

  async impact(sql: string, values: unknown[]) {
    try {
      const plan = await this.read_({ timeoutMs: 5000 }, async (c) => {
        const { rows } = await c.query({
          ...ALONE,
          text: `EXPLAIN (FORMAT JSON) ${sql}`,
          values,
        });
        const raw = rows[0]["QUERY PLAN"];
        return (typeof raw === "string" ? JSON.parse(raw) : raw)[0].Plan;
      });
      // the node on top is the change itself; what comes from below is what it changes
      const from = plan["Node Type"] === "ModifyTable" ? plan.Plans?.[0] : plan;
      return from?.["Plan Rows"] === undefined
        ? undefined
        : { rows: Number(from["Plan Rows"]), exact: false };
    } catch (e) {
      // wrong SQL is better known before the user is asked
      if (
        e instanceof DatabaseError &&
        ["syntax", "missing", "refused"].includes(e.why)
      )
        throw e;
      return undefined;
    }
  }

  write(steps: Step[], o: Pick<ReadOptions, "timeoutMs" | "signal">) {
    return this.withClient({ ...o, begin: "BEGIN" }, async (c) => {
      const began = Date.now();
      // a profile can point to a server whose sessions only read; that is what the user wanted then
      const out: Written = { affected: [], ms: 0 };
      for (const s of steps) {
        const r = await c.query({
          ...ALONE,
          text: s.sql,
          values: s.values,
          rowMode: "array",
        });
        const n = r.rowCount ?? undefined;
        if (s.most !== undefined && n !== undefined && n > s.most)
          throw new DatabaseError(
            `It would have changed ${n} rows, not ${s.most} as was approved. Everything was taken back.`,
            "refused",
          );
        out.affected.push(n);
        if (r.fields?.length > 0)
          out.returned = {
            columns: r.fields.map((f) => ({ name: f.name })),
            rows: (r.rows as Cell[][]).slice(0, 50),
          };
      }
      try {
        await c.query("COMMIT");
      } catch (e) {
        const known = this.explained(e);
        if (known.why === "connection")
          throw new DatabaseError(
            "The connection was lost while the change was being made final. Whether it is in the database is not known: look before you repeat it.",
            "connection",
          );
        throw known;
      }
      out.ms = Date.now() - began;
      return out;
    });
  }

  async databases() {
    const rows = await this.all(
      "SELECT datname FROM pg_database WHERE NOT datistemplate AND has_database_privilege(datname, 'CONNECT') ORDER BY 1",
    );
    return rows.map((r) => r.datname);
  }

  async schemas() {
    const rows = await this.all(
      `SELECT n.nspname AS name, count(c.oid)::int AS tables FROM pg_namespace n
       LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relkind IN ('r','p','v','m','f')
       WHERE ${NOT_SYSTEM} AND has_schema_privilege(n.oid, 'USAGE') GROUP BY 1 ORDER BY 1`,
    );
    return rows as { name: string; tables: number }[];
  }

  async tables(schema?: string, only?: string): Promise<TableSummary[]> {
    const rows = await this.all(
      `SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind, c.reltuples::float8 AS n,
         CASE WHEN c.relkind IN ('r','m','p') THEN pg_total_relation_size(c.oid)::float8 END AS bytes,
         (SELECT count(*)::int FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
         obj_description(c.oid, 'pg_class') AS comment
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r','p','v','m','f') AND NOT c.relispartition AND ${NOT_SYSTEM}
         AND ($1::text IS NULL OR n.nspname = $1) AND ($2::text IS NULL OR c.relname = $2)
       ORDER BY 1, 2`,
      [schema ?? null, only ?? null],
    );
    return rows.map((r) => ({
      schema: r.schema,
      name: r.name,
      kind:
        r.kind === "v"
          ? "view"
          : r.kind === "m"
            ? "materialized view"
            : "table",
      columns: r.columns,
      // -1: nobody has counted yet, not that it is empty
      ...(r.n >= 0 && r.kind !== "v" && { count: { n: r.n, exact: false } }),
      ...(r.bytes !== null && { bytes: r.bytes }),
      ...(r.comment && { comment: r.comment }),
    }));
  }

  async table(t: TableRef) {
    const all = await this.tables(t.schema, t.name);
    const is = all.find((x) => x.schema === "public") ?? all[0];
    return is && (await this.withFields([is], is.schema, is.name))[0];
  }

  async details(schema?: string) {
    return this.withFields(await this.tables(schema), schema);
  }

  private async withFields(
    list: TableSummary[],
    schema?: string,
    name?: string,
  ): Promise<TableDetails[]> {
    const on = [schema ?? null, name ?? null];
    /** The tables that are asked for, with their names: one query for all of them. */
    const REL = `(SELECT c.oid, n.nspname || '.' || c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r','p','v','m','f') AND NOT c.relispartition AND ${NOT_SYSTEM} AND ($1::text IS NULL OR n.nspname = $1) AND ($2::text IS NULL OR c.relname = $2)) r`;
    const [fields, indexes, checks, all] = await Promise.all([
      this.all(
        `SELECT r.t, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable,
           pg_get_expr(d.adbin, d.adrelid) AS dflt, a.attgenerated <> '' OR a.attidentity <> '' AS generated,
           a.attidentity AS identity, col_description(a.attrelid, a.attnum) AS comment, a.attnum::int AS num
         FROM ${REL} JOIN pg_attribute a ON a.attrelid = r.oid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
         WHERE a.attnum > 0 AND NOT a.attisdropped ORDER BY r.t, a.attnum`,
        on,
      ),
      this.all(
        `SELECT r.t, ic.relname AS name, i.indisunique AS uniq, i.indisprimary AS pk, i.indisvalid AS valid, i.indpred IS NOT NULL AS part,
           pg_get_indexdef(i.indexrelid) AS def, array_to_json(i.indkey::int[])::text AS nums, i.indnkeyatts::int AS used
         FROM ${REL} JOIN pg_index i ON i.indrelid = r.oid JOIN pg_class ic ON ic.oid = i.indexrelid
         ORDER BY r.t, i.indisprimary DESC, 2`,
        on,
      ),
      this.all(
        `SELECT r.t, k.conname || ': ' || pg_get_constraintdef(k.oid) AS def FROM ${REL} JOIN pg_constraint k ON k.conrelid = r.oid
         WHERE k.contype IN ('c','x') ORDER BY 1, 2`,
        on,
      ),
      this.foreignKeys(),
    ]);
    const by = (rows: any[]) => {
      const m = new Map<string, any[]>();
      for (const r of rows) (m.get(r.t) ?? m.set(r.t, []).get(r.t)!).push(r);
      return (t: TableRef) => m.get(`${t.schema}.${t.name}`) ?? [];
    };
    const [fieldsOf, indexesOf, checksOf] = [
      by(fields),
      by(indexes),
      by(checks),
    ];
    return list.map((is) => {
      const same = (a: TableRef) =>
        a.schema === is.schema && a.name === is.name;
      const own = indexesOf(is).map((x) => ({
        ...x,
        nums: (JSON.parse(x.nums) as number[]).slice(0, x.used),
      }));
      const key: number[] = own.find((x) => x.pk)?.nums ?? [];
      const cols = fieldsOf(is);
      return {
        ...is,
        fields: cols.map((f): TableColumn => ({
          name: f.name,
          type: f.type,
          nullable: f.nullable,
          ...(f.dflt && { default: f.dflt }),
          ...(f.identity && { default: "identity" }),
          ...(f.generated && { generated: true }),
          ...(f.comment && { comment: f.comment }),
          ...(key.includes(f.num) && { key: key.indexOf(f.num) + 1 }),
        })),
        foreignKeys: all.filter((k) => same(k.from)),
        referencedBy: all.filter((k) => same(k.to)),
        indexes: own.map((x) => ({
          name: x.name,
          columns: x.def.slice(x.def.indexOf(" USING ") + 7),
          unique: x.uniq,
          ...(x.pk
            ? { note: "primary key" }
            : !x.valid && { note: "not valid" }),
        })),
        checks: checksOf(is).map((x) => x.def),
        // an expression has the number 0, and of a part of the rows it says nothing about all
        uniques: own
          .filter((x) => x.uniq && !x.pk && !x.part && !x.nums.includes(0))
          .map((x) =>
            x.nums.map((n: number) => cols.find((f) => f.num === n)!.name),
          ),
      };
    });
  }

  async foreignKeys(schema?: string): Promise<ForeignKey[]> {
    const rows = await this.all(
      `SELECT n.nspname AS fs, c.relname AS ft, tn.nspname AS ts, tc.relname AS tt, k.confdeltype AS del,
         (SELECT json_agg(a.attname ORDER BY o)::text FROM unnest(k.conkey) WITH ORDINALITY u(num, o) JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.num) AS fc,
         (SELECT json_agg(a.attname ORDER BY o)::text FROM unnest(k.confkey) WITH ORDINALITY u(num, o) JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = u.num) AS tcs
       FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_class tc ON tc.oid = k.confrelid JOIN pg_namespace tn ON tn.oid = tc.relnamespace
       WHERE k.contype = 'f' AND k.conparentid = 0 AND ($1::text IS NULL OR n.nspname = $1) ORDER BY 1, 2, k.conname`,
      [schema ?? null],
    );
    const on: Record<string, string> = {
      c: "CASCADE",
      n: "SET NULL",
      d: "SET DEFAULT",
      r: "RESTRICT",
    };
    return rows.map((r) => ({
      from: { schema: r.fs, name: r.ft },
      columns: JSON.parse(r.fc),
      to: { schema: r.ts, name: r.tt },
      references: JSON.parse(r.tcs),
      ...(on[r.del] && { onDelete: on[r.del] }),
    }));
  }

  async close() {
    const p = this.pool;
    this.pool = undefined;
    await p?.end().catch(() => {});
  }

  /** What the server or the network said, in words, without the address of the user's password. */
  private explained(e: unknown): DatabaseError {
    if (e instanceof DatabaseError) return e;
    const x = e as {
      code?: string;
      message?: string;
      hint?: string;
      detail?: string;
      errors?: Error[];
    };
    const where = `${this.profile.host || "localhost"}:${this.profile.port || 5432}`;
    let message = (x.message || x.errors?.[0]?.message || String(e)).trim();
    if (this.password) message = message.split(this.password).join("•••");
    const hint = [x.detail, x.hint].filter(Boolean).join(" ");
    const said = `${message}${hint ? ` (${hint})` : ""}`;
    const code = x.code ?? "";
    if (code === "57014")
      return /timeout/i.test(message)
        ? new DatabaseError(
            "The query took longer than allowed and was ended by the server.",
            "timeout",
          )
        : new DatabaseError("Cancelled.", "cancelled");
    // of the cursor that every read goes through
    if (/DECLARE CURSOR/.test(message))
      return new DatabaseError(
        "There is a change of data inside of this query, and db_query only reads. Changes go through db_write.",
        "refused",
      );
    if (code === "25006")
      return new DatabaseError(
        `${said}. The transaction only reads; changes go through db_write.`,
        "refused",
      );
    if (code === "42501")
      return new DatabaseError(
        `${said}. The account of this connection is not allowed to do that.`,
        "refused",
      );
    if (/client password must be/i.test(message))
      return new DatabaseError(
        `${where} wants a password, and none is stored for ${this.profile.name}, or the editor cannot read it any more. The user types it in Settings → Databases → Edit.`,
        "login",
      );
    if (
      /^28/.test(code) ||
      (/password/i.test(message) && /SASL|client/i.test(message))
    )
      return new DatabaseError(
        `The login at ${where} failed: ${message}. The user can correct user and password in Settings → Databases.`,
        "login",
      );
    if (code === "3D000")
      return new DatabaseError(
        `${said}. Check the name of the database in the settings.`,
        "connection",
      );
    if (/^42(P01|703|883|P02|704)$/.test(code) || code === "3F000")
      return new DatabaseError(said, "missing");
    if (/^42/.test(code) || /^0A/.test(code) || /^22/.test(code))
      return new DatabaseError(said, "syntax");
    if (/^23/.test(code)) return new DatabaseError(said, "constraint");
    if (/^(40|55)/.test(code)) return new DatabaseError(said, "locked");
    if (
      /^(08|57P|53)/.test(code) ||
      /^E[A-Z]+$/.test(code) ||
      /terminated|timeout|closed|ended|SSL|certificate|self.signed/i.test(
        message,
      )
    )
      return new DatabaseError(
        `No connection to ${where}: ${message}${/does not support SSL/i.test(message) ? ". Set SSL to off for this connection if that is right." : ""}`,
        "connection",
      );
    return new DatabaseError(said);
  }
}
