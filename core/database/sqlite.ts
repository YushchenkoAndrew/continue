import * as fs from "node:fs";

import type { Database } from "sqlite3";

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
import { quoted, quotedTable } from "./sql";
import type {
  Cell,
  Column,
  DatabaseProfile,
  ForeignKey,
  TableDetails,
  TableRef,
  TableSummary,
} from "./types";

const COUNT_MS = 1500;
/** How long a file that somebody else is writing is waited for. */
const BUSY_MS = 3000;

export const cellOf = (v: unknown): Cell =>
  v === undefined || v === null
    ? null
    : Buffer.isBuffer(v)
      ? bytesNote(v.length)
      : typeof v === "bigint"
        ? String(v)
        : (v as Cell);

export const connectSqlite: Connect = (profile) => new Sqlite(profile);

/** One handle for each query: it can be interrupted alone, and never holds the file for longer. */
class Sqlite implements Driver {
  constructor(private profile: DatabaseProfile) {}

  private async open(write: boolean): Promise<Database> {
    const file = this.profile.file ?? "";
    const stat = await fs.promises.stat(file).catch(() => undefined);
    if (!stat)
      throw new DatabaseError(`There is no file ${file}.`, "connection");
    if (!stat.isFile())
      throw new DatabaseError(`${file} is not a file.`, "connection");
    const { default: sqlite3 } = await import("sqlite3");
    return new Promise((resolve, reject) => {
      // never OPEN_CREATE: a wrong path must not become an empty database
      const db = new sqlite3.Database(
        file,
        write ? sqlite3.OPEN_READWRITE : sqlite3.OPEN_READONLY,
        (e) => (e ? reject(this.explained(e)) : resolve(db)),
      );
      db.configure("busyTimeout", BUSY_MS);
    });
  }

  private async withDb<T>(
    o: { timeoutMs?: number; signal?: AbortSignal; write?: boolean },
    run: (all: Ask, db: Database) => Promise<T>,
  ): Promise<T> {
    if (o.signal?.aborted) throw new DatabaseError("Cancelled.", "cancelled");
    const db = await this.open(!!o.write);
    let late = false;
    const ask: Ask = (sql, values = []) =>
      late || o.signal?.aborted
        ? Promise.reject(new Error("interrupted"))
        : new Promise((resolve, reject) =>
            db.all(sql, values, (e: Error | null, rows: any[]) =>
              e ? reject(e) : resolve(rows),
            ),
          );
    // an interrupt is lost on a statement that has not begun yet: until it has ended, once more
    let again: ReturnType<typeof setInterval> | undefined;
    const stop = () => {
      db.interrupt();
      again ??= setInterval(() => db.interrupt(), 50);
    };
    const timer = setTimeout(() => {
      late = true;
      stop();
    }, o.timeoutMs ?? 15_000);
    o.signal?.addEventListener("abort", stop);
    try {
      if (!o.write) await ask("PRAGMA query_only = ON");
      return await run(ask, db);
    } catch (e) {
      if (o.signal?.aborted) throw new DatabaseError("Cancelled.", "cancelled");
      if (late)
        throw new DatabaseError(
          "The query took longer than allowed and was ended.",
          "timeout",
        );
      throw this.explained(e);
    } finally {
      clearTimeout(timer);
      clearInterval(again);
      o.signal?.removeEventListener("abort", stop);
      await new Promise<void>((r) => db.close(() => r()));
    }
  }

  async hello() {
    return this.withDb({}, async (ask) => {
      const [v] = await ask("SELECT sqlite_version() AS v");
      // the first real look into the file: here a file of another kind is noticed
      const [n] = await ask("SELECT count(*) AS n FROM sqlite_schema");
      return `SQLite ${v.v}, ${n.n} objects`;
    });
  }

  read(sql: string, values: unknown[], o: ReadOptions) {
    return this.withDb(o, async (ask) => {
      const began = Date.now();
      // in brackets: only a query can stand there
      const rows = await ask(
        `SELECT * FROM (\n${sql}\n) LIMIT ${Math.trunc(o.limit) + 1} OFFSET ${Math.trunc(o.offset ?? 0)}`,
        values,
      );
      const got = collector(o);
      const columns: Column[] = (
        await namesIn(rows[0], ask, sql, values, async (make) => {
          // a temporary table is no part of the file, which is open for reading only anyway
          await ask("PRAGMA query_only = OFF");
          try {
            await make();
          } finally {
            await ask("PRAGMA query_only = ON");
          }
        })
      ).map((name) => ({ name }));
      rows.every((r) => got.add(columns.map((c) => cellOf(r[c.name]))));
      return {
        columns,
        rows: got.rows,
        ...got.result(),
        ms: Date.now() - began,
      };
    });
  }

  explain(
    sql: string,
    values: unknown[],
    _run: boolean,
    o: Pick<ReadOptions, "timeoutMs" | "signal">,
  ) {
    return this.withDb(o, async (ask) => {
      const rows = await ask(`EXPLAIN QUERY PLAN ${sql}`, values);
      const depth = new Map<number, number>();
      return rows
        .map((r) => {
          const d = (depth.get(r.parent) ?? -1) + 1;
          depth.set(r.id, d);
          return `${"  ".repeat(d)}${r.detail}`;
        })
        .join("\n");
    });
  }

  async impact(
    sql: string,
    values: unknown[],
    count: { table: string; where?: string } | undefined,
  ) {
    return this.withDb({ timeoutMs: 5000 }, async (ask) => {
      // says what is wrong with the statement, and does nothing
      await ask(`EXPLAIN ${sql}`, values);
      if (!count) return undefined;
      const { text, own } = ownParams(count.where ?? "1", values);
      const [r] = await ask(
        `SELECT count(*) AS n FROM ${count.table} WHERE ${text}`,
        own,
      );
      return { rows: Number(r.n), exact: true };
    });
  }

  write(steps: Step[], o: Pick<ReadOptions, "timeoutMs" | "signal">) {
    return this.withDb({ ...o, write: true }, async (ask, db) => {
      const began = Date.now();
      await ask("PRAGMA foreign_keys = ON");
      await ask("BEGIN IMMEDIATE");
      const out: Written = { affected: [], ms: 0 };
      try {
        for (const s of steps) {
          const [before] = await ask("SELECT total_changes() AS n");
          const rows = await ask(s.sql, s.values);
          const [after] = await ask(
            "SELECT changes() AS n, total_changes() AS t",
          );
          const n = after.t === before.n ? 0 : Number(after.n);
          if (s.most !== undefined && n > s.most)
            throw new DatabaseError(
              `It would have changed ${n} rows, not ${s.most} as was approved. Everything was taken back.`,
              "refused",
            );
          out.affected.push(
            /^\s*(create|alter|drop)/i.test(s.sql) ? undefined : n,
          );
          if (rows.length > 0)
            out.returned = {
              columns: Object.keys(rows[0]).map((name) => ({ name })),
              rows: rows.slice(0, 50).map((r) => Object.values(r).map(cellOf)),
            };
        }
        await ask("COMMIT");
      } catch (e) {
        // an interrupt or some errors have taken it back already
        await new Promise<void>((r) => db.run("ROLLBACK", () => r()));
        throw e;
      }
      out.ms = Date.now() - began;
      return out;
    });
  }

  async databases() {
    return [this.profile.file ?? ""];
  }

  async schemas() {
    return this.withDb({}, async (ask) => {
      const [r] = await ask(
        "SELECT count(*) AS n FROM sqlite_schema WHERE type IN ('table','view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
      );
      return [{ name: "main", tables: Number(r.n) }];
    });
  }

  async tables(_schema?: string, only?: string): Promise<TableSummary[]> {
    const list = await this.withDb({}, (ask) =>
      ask(
        `SELECT name, type, sql, (SELECT count(*) FROM pragma_table_xinfo(m.name) WHERE hidden <> 1) AS columns
         FROM sqlite_schema m WHERE type IN ('table','view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
         ${only ? "AND name = ? COLLATE NOCASE" : ""} ORDER BY name`,
        only ? [only] : [],
      ),
    );
    const out: TableSummary[] = [];
    // counting reads the whole table: together it may take a moment, not longer
    let left = COUNT_MS * 2;
    for (const t of list) {
      const virtual = /^create\s+virtual/i.test(t.sql ?? "");
      const began = Date.now();
      const count =
        t.type === "table" && left > 0
          ? await this.count({ name: t.name }, Math.min(left, COUNT_MS))
          : undefined;
      left -= Date.now() - began;
      out.push({
        name: t.name,
        kind: t.type === "view" ? "view" : virtual ? "virtual table" : "table",
        columns: Number(t.columns),
        ...(count && { count }),
      });
    }
    return out;
  }

  private async count(t: TableRef, timeoutMs: number) {
    try {
      const [r] = await this.withDb({ timeoutMs }, (ask) =>
        ask(`SELECT count(*) AS n FROM ${quotedTable(t)}`),
      );
      return { n: Number(r.n), exact: true };
    } catch {
      // the highest number of a row: there can be gaps below it
      const [r] = await this.withDb({ timeoutMs: 500 }, (ask) =>
        ask(`SELECT max(rowid) AS n FROM ${quotedTable(t)}`),
      ).catch(() => []);
      return r ? { n: Number(r.n ?? 0), exact: false } : undefined;
    }
  }

  async details() {
    const all = await this.foreignKeys();
    const out: TableDetails[] = [];
    for (const t of await this.tables()) out.push(await this.fieldsOf(t, all));
    return out;
  }

  async table(t: TableRef) {
    const [is] = await this.tables(undefined, t.name);
    return is && (await this.fieldsOf(is, await this.foreignKeys()));
  }

  private fieldsOf(is: TableSummary, all: ForeignKey[]): Promise<TableDetails> {
    const same = (a: TableRef) =>
      a.name.toLowerCase() === is.name.toLowerCase();
    return this.withDb({}, async (ask) => {
      const fields = await ask(`PRAGMA table_xinfo(${quoted(is.name)})`);
      const list = await ask(`PRAGMA index_list(${quoted(is.name)})`);
      const indexes = [];
      const uniques: string[][] = [];
      for (const x of list) {
        const parts = await ask(`PRAGMA index_info(${quoted(x.name)})`);
        if (
          x.unique &&
          x.origin !== "pk" &&
          !x.partial &&
          parts.every((p) => p.name)
        )
          uniques.push(parts.map((p) => p.name));
        indexes.push({
          name: x.name,
          columns: `(${parts.map((p) => p.name ?? "expression").join(", ")})`,
          unique: !!x.unique,
          ...(x.origin === "pk"
            ? { note: "primary key" }
            : x.partial && { note: "partial" }),
        });
      }
      const [made] = await ask("SELECT sql FROM sqlite_schema WHERE name = ?", [
        is.name,
      ]);
      return {
        ...is,
        fields: fields
          .filter((f) => f.hidden !== 1)
          .map((f) => ({
            name: f.name,
            type: f.type || "any",
            nullable: !f.notnull && !f.pk,
            ...(f.dflt_value !== null && { default: String(f.dflt_value) }),
            ...(f.pk > 0 && { key: Number(f.pk) }),
            ...(f.hidden > 1 && { generated: true }),
          })),
        foreignKeys: all.filter((k) => same(k.from)),
        referencedBy: all.filter((k) => same(k.to)),
        indexes,
        checks: /\bcheck\s*\(/i.test(made?.sql ?? "")
          ? [String(made.sql).replace(/\s+/g, " ").slice(0, 600)]
          : [],
        uniques,
      };
    });
  }

  async foreignKeys(): Promise<ForeignKey[]> {
    return this.withDb({}, async (ask) => {
      const rows = await ask(
        `SELECT m.name AS ft, f.id, f.seq, f."table" AS tt, f."from" AS fc, f."to" AS tc, f.on_delete AS del
         FROM sqlite_schema m, pragma_foreign_key_list(m.name) f WHERE m.type = 'table' ORDER BY m.name, f.id, f.seq`,
      );
      const keys = new Map<string, ForeignKey>();
      for (const r of rows) {
        const id = `${r.ft}/${r.id}`;
        const k: ForeignKey = keys.get(id) ?? {
          from: { name: r.ft },
          columns: [],
          to: { name: r.tt },
          references: [],
          ...(r.del !== "NO ACTION" && { onDelete: r.del }),
        };
        k.columns.push(r.fc);
        k.references.push(r.tc ?? "its primary key");
        keys.set(id, k);
      }
      return [...keys.values()];
    });
  }

  async close() {}

  private explained(e: unknown): DatabaseError {
    if (e instanceof DatabaseError) return e;
    const x = e as { code?: string; message?: string };
    const said = (x.message ?? String(e)).replace(/^SQLITE_\w+:\s*/, "");
    switch (x.code) {
      case "SQLITE_READONLY":
        return new DatabaseError(
          `${said}. The file was opened for reading; changes go through db_write.`,
          "refused",
        );
      case "SQLITE_BUSY":
      case "SQLITE_LOCKED":
        return new DatabaseError(
          `${said}: another program is writing to it. Try again in a moment.`,
          "locked",
        );
      case "SQLITE_NOTADB":
        return new DatabaseError(
          "This is not a SQLite database, or it is encrypted.",
          "connection",
        );
      case "SQLITE_CORRUPT":
        return new DatabaseError(`The file is damaged: ${said}`, "connection");
      case "SQLITE_CANTOPEN":
      case "SQLITE_PERM":
      case "SQLITE_AUTH":
        return new DatabaseError(
          `${this.profile.file} cannot be opened: ${said}`,
          "connection",
        );
      case "SQLITE_CONSTRAINT":
        return new DatabaseError(said, "constraint");
      default:
        return new DatabaseError(
          said,
          /no such (table|column|function)/i.test(said)
            ? "missing"
            : x.code === "SQLITE_ERROR"
              ? "syntax"
              : "other",
        );
    }
  }
}

type Ask = (sql: string, values?: unknown[]) => Promise<any[]>;

/**
 * The names of the columns in their order. The driver hands over objects, and JavaScript puts names
 * like "2026" first in one: then a table without rows is asked for the order.
 */
export async function namesIn(
  first: Record<string, unknown> | undefined,
  ask: Ask,
  sql: string,
  values: unknown[],
  unlocked: (make: () => Promise<unknown>) => Promise<void> = async (make) => {
    await make();
  },
): Promise<string[]> {
  const names = Object.keys(
    first ??
      (
        await ask(
          `SELECT q.* FROM (SELECT 1) LEFT JOIN (\n${sql}\n) q ON 0 LIMIT 1`,
          values,
        )
      )[0] ??
      {},
  );
  if (names.length < 2 || !names.some((n) => /^\d+$/.test(n))) return names;
  await unlocked(() =>
    ask(
      `CREATE TEMP TABLE _order AS SELECT * FROM (\n${sql}\n) LIMIT 0`,
      values,
    ),
  );
  const ordered = (await ask("PRAGMA temp.table_info(_order)")).map(
    (c) => c.name as string,
  );
  await unlocked(() => ask("DROP TABLE temp._order"));
  return ordered.length === names.length &&
    ordered.every((n) => names.includes(n))
    ? ordered
    : names;
}

/** The parameters `?3` of a part of a statement, numbered from 1 again. */
export function ownParams(part: string, values: unknown[]) {
  const own: any[] = [];
  const at = new Map<string, number>();
  const text = part.replace(
    /'(?:[^']|'')*'|"(?:[^"]|"")*"|\?(\d+)/g,
    (all, n) => {
      if (!n) return all;
      if (!at.has(n)) at.set(n, own.push(values[Number(n) - 1]));
      return `?${at.get(n)}`;
    },
  );
  return { text, own };
}
