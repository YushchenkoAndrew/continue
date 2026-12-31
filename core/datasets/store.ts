import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import type { Database } from "sqlite3";

import type { IDE } from "..";
import type { Cell, Column } from "../database/types";
import { cellOf, namesIn } from "../database/sqlite";
import { DatabaseError } from "../database/driver";
import { DatabaseManager } from "../database/manager";
import {
  isRead,
  oneStatement,
  quoted,
  quotedTable,
  withParams,
} from "../database/sql";
import { limits } from "../database/store";
import { isSecurityConcern } from "../indexing/ignore";
import { leadsOutOfWorkspace } from "../tools/policies/realPath";
import { coreStats } from "../util/coreStats";
import { findInWorkspace } from "../util/workspacePath";
import { FORMATS, parseFile, ParseOptions } from "./parse";
import { DataColumn, DataError, Dataset, DataType, Origin } from "./types";

/**
 * The datasets of this window: tables in one SQLite database that nothing else can see. It is made
 * with an empty name, which means a temporary file that SQLite removes with the connection. Queries
 * over it are a SELECT in brackets, so all that they can do is read these tables.
 */
const MAX_DATASETS = 40;
const MAX_ROWS = 2_000_000;
const MAX_FILE = 1_000_000_000;
const TIMEOUT_MS = 60_000;
/** Values of one INSERT; SQLite takes 32,766. */
const MAX_VALUES = 30_000;

/** Results of queries that can still be named; more than enough for one task. */
const MAX_RESULTS = 20;
const MAX_CELLS = 200_000;

type Ask = (sql: string, values?: unknown[]) => Promise<any[]>;
interface Result {
  origin: Origin;
  columns: Column[];
  rows: Cell[][];
  partial?: string;
  key: string;
}

export class DatasetStore {
  private static instance = new DatasetStore();
  static getInstance = () => DatasetStore.instance;

  private db: Promise<Database> | undefined;
  private sets = new Map<string, Dataset>();
  /** Of a dataset made from a file: which one, as it was then, and how it was read. */
  private files = new Map<string, { file: string; as: string }>();
  private queue: Promise<unknown> = Promise.resolve();
  private versions = 0;
  private stops = new Map<string, () => void>();
  private readonly window = randomUUID().slice(0, 8);
  /** What queries returned, in memory until somebody wants to work with it. */
  private results = new Map<string, Result>();
  private lastResult = 0;
  private waking: Promise<void> = Promise.resolve();
  /** Datasets that are being made. */
  private making = new Set<Promise<unknown>>();

  private async open(): Promise<Database> {
    this.db ??= import("sqlite3").then(
      ({ default: sqlite3 }) =>
        new Promise((resolve, reject) => {
          const db: Database = new sqlite3.Database("", (e) =>
            e ? reject(e) : resolve(db),
          );
        }),
    );
    return this.db;
  }

  /** One after the other: what is made in one step is there in the next. */
  private turn<T>(
    job: (ask: Ask) => Promise<T>,
    o: { timeoutMs?: number; toolCallId?: string } = {},
  ): Promise<T> {
    const run = async () => {
      const db = await this.open();
      let why: "late" | "stopped" | undefined;
      let busy = false;
      const ask: Ask = (sql, values = []) =>
        why
          ? Promise.reject(new Error("interrupted"))
          : new Promise((resolve, reject) => {
              busy = true;
              db.all(sql, values, (e: Error | null, rows: any[]) => {
                busy = false;
                e ? reject(e) : resolve(rows);
              });
            });
      // an interrupt is lost on a statement that has not begun yet
      let again: ReturnType<typeof setInterval> | undefined;
      const stop = (w: typeof why) => () => {
        why = w;
        db.interrupt();
        again ??= setInterval(() => busy && db.interrupt(), 50);
      };
      const timer = setTimeout(stop("late"), o.timeoutMs ?? TIMEOUT_MS);
      if (o.toolCallId) this.stops.set(o.toolCallId, stop("stopped"));
      try {
        return await job(ask);
      } catch (e) {
        if (why === "stopped")
          throw new DatabaseError("Cancelled.", "cancelled");
        if (why === "late")
          throw new DatabaseError(
            `That took more than ${(o.timeoutMs ?? TIMEOUT_MS) / 1000} seconds and was ended. Filter or group first.`,
            "timeout",
          );
        if (e instanceof DataError || e instanceof DatabaseError) throw e;
        const m = (e instanceof Error ? e.message : String(e)).replace(
          /^SQLITE_\w+:\s*/,
          "",
        );
        throw new DataError(
          /no such table/.test(m)
            ? `${m}. Datasets that are there: ${[...this.sets.keys()].join(", ") || "none"}. A file is read with sources={"name":"path"}.`
            : /no such function: (\w+)/.test(m)
              ? `${m}. The datasets are in SQLite. Median, percentiles, deviation, correlation and outliers are in data_analyze.`
              : m,
        );
      } finally {
        clearTimeout(timer);
        clearInterval(again);
        if (o.toolCallId) this.stops.delete(o.toolCallId);
      }
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  cancel(toolCallId: string): void {
    this.stops.get(toolCallId)?.();
  }

  list = (): Dataset[] => [...this.sets.values()];
  get = (name: string): Dataset | undefined =>
    this.sets.get(name.toLowerCase());

  /**
   * Several calls of one answer run at the same time, and a later one may name what an earlier one is
   * still reading: then it waits for it.
   */
  track<T>(job: Promise<T>): Promise<T> {
    const p = job.catch(() => {});
    this.making.add(p);
    void p.then(() => this.making.delete(p));
    return job;
  }
  private async made(): Promise<void> {
    await Promise.all(this.making);
  }

  // ---------------------------------------------------------------- results

  /**
   * A result gets a name under which charts, tables and queries take it, so the database is not asked
   * a second time. It costs nothing until it is used.
   */
  remember(r: Omit<Result, "key">): { name: string; key: string } {
    let name: string;
    do name = `result_${++this.lastResult}`;
    while (this.sets.has(name));
    const key = `${this.window}:${name}`;
    this.results.set(name, { ...r, key });
    const cells = () =>
      [...this.results.values()].reduce(
        (n, x) => n + x.rows.length * x.columns.length,
        0,
      );
    for (const old of this.results.keys()) {
      if (this.results.size <= MAX_RESULTS && cells() <= MAX_CELLS) break;
      if (old !== name) this.results.delete(old);
    }
    return { name, key };
  }

  /** Makes datasets of the results that are named here. */
  wake(text: string): Promise<void> {
    const names = new Set(text.toLowerCase().match(/\bresult_\d+\b/g));
    if (names.size === 0) return Promise.resolve();
    const run = async () => {
      for (const n of names) {
        const r = this.results.get(n);
        if (!r || this.sets.has(n)) continue;
        await this.fromRows(n, r.origin, r.columns, r.rows, r.partial, {
          key: r.key,
        });
        this.results.delete(n);
      }
    };
    // two that ask at the same time would make it twice
    const p = this.waking.then(run, run);
    this.waking = p.catch(() => {});
    return p;
  }

  /**
   * Rows for a table in the chat: any part, in the order of any column. Undefined when the data is
   * not there any more, or is another one under the same name.
   */
  async page(
    ref: { name: string; key: string },
    o: {
      columns: string[];
      offset: number;
      limit: number;
      sort?: { column: string; desc?: boolean };
    },
  ): Promise<Cell[][] | undefined> {
    await this.wake(ref.name);
    const set = this.get(ref.name);
    if (!set || set.key !== ref.key) return undefined;
    const has = (c: string) => set.columns.some((x) => x.name === c);
    if (o.columns.length === 0 || !o.columns.every(has)) return undefined;
    if (o.sort && !has(o.sort.column)) return undefined;
    const by = o.sort && quoted(o.sort.column);
    const rows = await this.ask(
      `SELECT ${o.columns.map((c, i) => `${quoted(c)} AS c${i}`).join(", ")} FROM ${quoted(set.name)} ORDER BY ${by ? `${by} IS NULL, ${by}${o.sort!.desc ? " DESC" : ""}, ` : ""}rowid LIMIT ? OFFSET ?`,
      [Math.max(0, Math.trunc(o.limit)), Math.max(0, Math.trunc(o.offset))],
    );
    return rows.map((r) => o.columns.map((_, i) => cellOf(r[`c${i}`])));
  }

  /** A name that can stand in SQL without quotes. */
  private nameFor(wanted: string, own?: string): string {
    let base = wanted
      .normalize("NFKD")
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 40);
    if (!/^[a-z]/.test(base) || /^sqlite_/.test(base)) base = `data_${base}`;
    if (RESERVED.has(base)) base += "_data";
    let name = base;
    for (let n = 2; this.sets.has(name) && name !== own; n++)
      name = `${base}_${n}`;
    return name;
  }

  // ---------------------------------------------------------------- filling

  private async fill(
    o: {
      name: string;
      replace?: boolean;
      origin: Origin;
      toolCallId?: string;
      issues?: string[];
      partial?: string;
      key?: string;
      passing?: boolean;
    },
    make: (
      table: string,
      ask: Ask,
    ) => Promise<{
      issues?: string[];
      partial?: string;
      /** Known without looking at every value once more. */
      known?: Pick<Dataset, "columns" | "rows">;
    } | void>,
  ): Promise<Dataset> {
    if (!this.sets.has(o.name) && this.sets.size >= MAX_DATASETS)
      await this.drop(
        [...this.sets.values()].sort(
          (a, b) => Number(!!b.passing) - Number(!!a.passing) || a.at - b.at,
        )[0].name,
      );
    const fresh = `new_${++this.versions}`;
    return this.turn(
      async (ask) => {
        try {
          const got = await make(quoted(fresh), ask);
          const { columns, rows } = got?.known ?? (await describe(ask, fresh));
          const set: Dataset = {
            name: o.name,
            origin: o.origin,
            columns,
            rows,
            issues: [...(o.issues ?? []), ...(got?.issues ?? [])],
            ...((got?.partial ?? o.partial) && {
              partial: got?.partial ?? o.partial,
            }),
            version: this.versions,
            key: o.key ?? `${this.window}:${this.versions}`,
            ...(o.passing && { passing: true }),
            at: Date.now(),
          };
          // the one from before stays until the new one is complete
          await ask(`DROP TABLE IF EXISTS ${quoted(o.name)}`);
          await ask(`ALTER TABLE ${quoted(fresh)} RENAME TO ${quoted(o.name)}`);
          this.sets.set(o.name, set);
          this.files.delete(o.name);
          return set;
        } catch (e) {
          const db = await this.open();
          // stopped between two statements, the transaction of the rows is still open
          await new Promise<void>((r) => db.run("ROLLBACK", () => r()));
          await new Promise<void>((r) =>
            db.run(`DROP TABLE IF EXISTS ${quoted(fresh)}`, () => r()),
          );
          throw e;
        }
      },
      { toolCallId: o.toolCallId, timeoutMs: 5 * TIMEOUT_MS },
    );
  }

  private async drop(name: string) {
    this.sets.delete(name);
    this.files.delete(name);
    await this.turn((ask) => ask(`DROP TABLE IF EXISTS ${quoted(name)}`));
  }

  fromFile(
    ide: IDE,
    given: string,
    o: Partial<ParseOptions> & { as?: string; toolCallId?: string } = {},
  ): Promise<Dataset> {
    return this.track(this.readFile(ide, given, o));
  }
  private async readFile(
    ide: IDE,
    given: string,
    o: Partial<ParseOptions> & { as?: string; toolCallId?: string },
  ): Promise<Dataset> {
    const { uri, outside, path: shown } = await findInWorkspace(given, ide);
    if (!uri || outside || (await leadsOutOfWorkspace(uri, ide)))
      throw new DataError(`There is no ${given} in the workspace.`);
    if (
      isSecurityConcern(path.basename(given)) &&
      !(path.extname(given).toLowerCase() in FORMATS)
    )
      throw new DataError(`${given} may hold credentials.`);
    if (!uri.startsWith("file:"))
      throw new DataError(`${given} is not on this computer.`);
    const file = fileURLToPath(uri);
    const stat = await fs.promises.stat(file);
    if (stat.size > MAX_FILE)
      throw new DataError(
        `${given} has ${Math.round(stat.size / 1e6)} MB, more than can be read here (${MAX_FILE / 1e6} MB). Load it into a database and connect to that.`,
      );
    const as = JSON.stringify([
      stat.mtimeMs,
      stat.size,
      o.delimiter,
      o.encoding,
      o.header,
    ]);
    // the same file can be there under several names, each of them asked for by a query
    const own = [...this.files]
      .filter(([, f]) => f.file === file)
      .map(([n, f]) => ({ set: this.sets.get(n)!, same: f.as === as }));
    const twin = own.find((x) => x.same)?.set;
    const before = o.as
      ? own.find(({ set: { name } }) => this.nameFor(o.as!, name) === name)
      : (own.find((x) => x.same) ?? own[0]);
    coreStats.cache("data files", !!twin);
    if (before?.same) return before.set;
    const name = this.nameFor(
      o.as ?? path.basename(file).replace(/\.\w+$/, ""),
      before?.set.name,
    );
    const parsed = twin
      ? undefined
      : await parseFile(file, { ...o, maxRows: MAX_ROWS });
    const set = await this.fill(
      {
        name,
        origin: twin
          ? twin.origin
          : { kind: "file", path: shown, format: parsed!.about },
        toolCallId: o.toolCallId,
      },
      async (table, ask) => {
        if (twin && this.sets.get(twin.name) === twin) {
          await ask(
            `CREATE TABLE ${table} AS SELECT * FROM ${quoted(twin.name)}`,
          );
          return { ...twin, known: twin };
        }
        const { names, rows, issues, cut } =
          parsed ?? (await parseFile(file, { ...o, maxRows: MAX_ROWS }));
        await insert(ask, table, names, rows);
        return {
          issues: issues(),
          ...(cut() && {
            partial: `only the first ${MAX_ROWS.toLocaleString("en")} rows were read`,
          }),
        };
      },
    );
    this.files.set(name, { file, as });
    return set;
  }

  /** Rows of a database, as a dataset. Numbers become numbers where nothing is lost. */
  async fromRows(
    wanted: string,
    origin: Origin,
    columns: Column[],
    rows: Cell[][],
    partial?: string,
    passing?: { key?: string },
  ): Promise<Dataset> {
    const issues: string[] = [];
    const names = distinct(columns.map((c) => c.name));
    const numeric = columns.map((c) =>
      /^(numeric|decimal|bigint|money|double|real|integer|smallint)/i.test(
        c.type ?? "",
      ),
    );
    const long = new Set<number>();
    const converted = rows.map((r) =>
      r.map((v, i) => {
        if (typeof v === "boolean") return String(v);
        if (!numeric[i] || typeof v !== "string") return v;
        const n = Number(v);
        if (
          !Number.isFinite(n) ||
          (/^-?\d+$/.test(v) && !Number.isSafeInteger(n))
        ) {
          long.add(i);
          return v;
        }
        return n;
      }),
    );
    for (const i of long)
      issues.push(
        `${names[i]}: numbers that are too long to be exact are kept as text.`,
      );
    async function* all() {
      for (let i = 0; i < converted.length; i += 500)
        yield converted.slice(i, i + 500);
    }
    const own =
      this.get(wanted)?.origin.kind === "query"
        ? wanted.toLowerCase()
        : undefined;
    return this.fill(
      {
        name: this.nameFor(wanted, own),
        origin,
        issues,
        partial,
        ...(passing && { passing: true, key: passing.key }),
      },
      (table, ask) => insert(ask, table, names, all()),
    );
  }

  /** The result of a query over datasets, kept as another one. */
  async derive(
    wanted: string,
    sql: string,
    params: unknown,
    toolCallId?: string,
    passing?: boolean,
  ): Promise<Dataset> {
    await this.made();
    return this.track(this.deriveNow(wanted, sql, params, toolCallId, passing));
  }
  private async deriveNow(
    wanted: string,
    sql: string,
    params: unknown,
    toolCallId?: string,
    passing?: boolean,
  ): Promise<Dataset> {
    await this.wake(sql);
    const { text, values, from } = this.query(sql, params);
    const own =
      !passing && this.get(wanted)?.origin.kind === "derived"
        ? wanted.toLowerCase()
        : undefined;
    const inherited = from.flatMap((n) =>
      this.get(n)!.partial ? [`${n}: ${this.get(n)!.partial}`] : [],
    );
    return this.fill(
      {
        name: this.nameFor(wanted, own),
        origin: { kind: "derived", sql: withValues(text, values), from },
        partial: inherited.join("; ") || undefined,
        toolCallId,
        passing,
      },
      async (table, ask) => {
        await ask(
          `CREATE TABLE ${table} AS SELECT * FROM (\n${withValues(text, values)}\n) LIMIT ${MAX_ROWS}`,
        );
      },
    );
  }

  // ---------------------------------------------------------------- asking

  private query(sql: string, params: unknown) {
    const s = oneStatement(sql, "sqlite");
    if (!isRead(s))
      throw new DataError(
        "Datasets are only queried: SELECT or WITH … SELECT. The result can be kept with save_as, and written to a file with data_export.",
      );
    const { text, values } = withParams(s, params, "sqlite");
    const words = new Set(
      s.tokens
        .filter((t) => t.kind === "word" || t.kind === "name")
        .map((t) => t.text.toLowerCase()),
    );
    return {
      text,
      values,
      from: [...this.sets.keys()].filter((n) => words.has(n)),
    };
  }

  async select(
    sql: string,
    params: unknown,
    o: { limit: number; offset?: number; toolCallId?: string },
  ): Promise<{
    columns: Column[];
    rows: Cell[][];
    total: number;
    ms: number;
    from: string[];
  }> {
    await this.made();
    await this.wake(sql);
    const { text, values, from } = this.query(sql, params);
    return this.turn(async (ask) => {
      const began = Date.now();
      const rows = await ask(
        `SELECT * FROM (\n${text}\n) LIMIT ${o.limit} OFFSET ${o.offset ?? 0}`,
        values,
      );
      const total =
        rows.length < o.limit && (rows.length > 0 || !o.offset)
          ? (o.offset ?? 0) + rows.length
          : Number(
              (await ask(`SELECT count(*) AS n FROM (\n${text}\n)`, values))[0]
                .n,
            );
      const names = await namesIn(rows[0], ask, text, values);
      return {
        columns: names.map((name) => ({ name })),
        rows: rows.map((r) => names.map((n) => cellOf(r[n]))),
        total,
        ms: Date.now() - began,
        from,
      };
    }, o);
  }

  /** For the analysis: SQL that is written there, over one table. */
  ask(
    sql: string,
    values: unknown[] = [],
    toolCallId?: string,
  ): Promise<any[]> {
    return this.turn((ask) => ask(sql, values), { toolCallId });
  }

  /**
   * What `source` means: a dataset, a file of the workspace, or a table of a connection
   * (`shop:public.orders`), which is copied up to the limit.
   */
  async resolve(
    ide: IDE,
    source: string,
    toolCallId?: string,
  ): Promise<Dataset> {
    await this.wake(source);
    if (/^\w+$/.test(source) && !this.get(source)) {
      // the call that makes it may have been sent a moment before this one
      if (this.making.size === 0) await new Promise((r) => setTimeout(r, 200));
      await this.made();
    }
    const known = this.get(source);
    // a file is looked at again: it may have changed
    if (known && known.origin.kind !== "file") return known;
    if (known?.origin.kind === "file") {
      const p = known.origin.path;
      return this.fromFile(ide, p, { as: known.name, toolCallId }).catch(
        () => known,
      );
    }
    if (path.extname(source).toLowerCase() in FORMATS)
      return this.fromFile(ide, source, { toolCallId });
    const at = source.indexOf(":");
    if (at > 1) {
      const m = DatabaseManager.getInstance();
      const c = await m.current(ide, source.slice(0, at));
      const [name, schema] = source
        .slice(at + 1)
        .split(".")
        .reverse();
      const table = await c.driver.table({ name, schema });
      if (!table)
        throw new DataError(
          `${c.profile.name} has no table ${source.slice(at + 1)}.`,
        );
      const sql = `SELECT * FROM ${quotedTable(table)}`;
      return (await saveQuery(m, c, sql, [], name, toolCallId)).set;
    }
    throw new DataError(
      `There is no dataset "${source}". ${this.sets.size > 0 ? `There are: ${[...this.sets.keys()].join(", ")}. ` : ""}A source is a file of the workspace (data/sales.csv), a table of a connected database (connection:table), or the name a result was kept under.`,
    );
  }
}

/** Runs a query on a connection and keeps what comes back. */
export const saveQuery = (...a: Parameters<typeof saveNow>) =>
  DatasetStore.getInstance().track(saveNow(...a));
async function saveNow(
  m: DatabaseManager,
  c: Awaited<ReturnType<DatabaseManager["current"]>>,
  sql: string,
  values: unknown[],
  as: string,
  toolCallId?: string,
) {
  const { saved, seconds } = limits();
  const { result } = await m.run(
    c,
    { sql, toolCallId },
    (signal) =>
      c.driver.read(sql, values, {
        limit: saved,
        timeoutMs: seconds * 1000,
        maxChars: 300_000_000,
        signal,
      }),
    (r) => r.rows.length,
  );
  const set = await DatasetStore.getInstance().fromRows(
    as,
    {
      kind: "query",
      connection: c.profile.name,
      sql,
      ...(values.length > 0 && { values: JSON.stringify(values) }),
    },
    result.columns,
    result.rows,
    result.more
      ? `only the first ${result.rows.length.toLocaleString("en")} rows were copied`
      : undefined,
  );
  return { set, result };
}

const RESERVED = new Set(
  "all and as between by case create default delete distinct drop else exists from group having in index insert into is join left like limit not null on or order select set table then to union unique update using values view when where with".split(
    " ",
  ),
);

/** For the text that is kept as the recipe: it has to run without the values at its side. */
function withValues(text: string, values: unknown[]): string {
  if (values.length === 0) return text;
  return text.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|\?(\d+)/g, (all, n) => {
    if (!n) return all;
    const v = values[Number(n) - 1];
    return v === null
      ? "NULL"
      : typeof v === "number"
        ? String(v)
        : typeof v === "boolean"
          ? String(Number(v))
          : `'${String(v).replace(/'/g, "''")}'`;
  });
}

/** The names that columns get as a dataset. */
export function distinct(names: string[]): string[] {
  const seen = new Set<string>();
  return names.map((raw) => {
    let n = raw || "column";
    for (let i = 2; seen.has(n.toLowerCase()); i++)
      n = `${raw || "column"}_${i}`;
    seen.add(n.toLowerCase());
    return n;
  });
}

async function insert(
  ask: Ask,
  table: string,
  names: string[],
  rows: AsyncIterable<Cell[][]>,
) {
  // no type is declared, so SQLite changes no value
  await ask(`CREATE TABLE ${table} (${names.map(quoted).join(", ")})`);
  const one = `(${names.map(() => "?").join(",")})`;
  const most = Math.max(1, Math.floor(MAX_VALUES / names.length));
  await ask("BEGIN");
  try {
    for await (const batch of rows)
      for (let i = 0; i < batch.length; i += most) {
        const some = batch.slice(i, i + most);
        await ask(
          `INSERT INTO ${table} VALUES ${some.map(() => one).join(",")}`,
          some.flat(),
        );
      }
    await ask("COMMIT");
  } catch (e) {
    await ask("ROLLBACK").catch(() => {});
    throw e;
  }
}

const DATE = "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]";

/** The type of a column is what its values are, all of them and not only the first ones. */
async function describe(
  ask: Ask,
  table: string,
): Promise<{ columns: DataColumn[]; rows: number }> {
  const names: string[] = (
    await ask(`PRAGMA table_info(${quoted(table)})`)
  ).map((c) => c.name);
  const columns: DataColumn[] = [];
  let rows = 0;
  for (let i = 0; i < names.length; i += 50) {
    const some = names.slice(i, i + 50);
    const [r] = await ask(
      `SELECT count(*) AS n, ${some
        .map((name, k) => {
          const c = quoted(name);
          return `count(${c}) AS a${k}, sum(typeof(${c}) = 'integer') AS i${k}, sum(typeof(${c}) = 'real') AS r${k}, sum(${c} GLOB '${DATE}') AS d${k}, sum(${c} GLOB '${DATE}[ T][0-9][0-9]:[0-9][0-9]*') AS t${k}, sum(${c} IN ('true', 'false', 'TRUE', 'FALSE', 'True', 'False')) AS b${k}`;
        })
        .join(", ")} FROM ${quoted(table)}`,
    );
    rows = Number(r.n);
    some.forEach((name, k) => {
      const all = Number(r[`a${k}`]);
      const n = (x: string) => Number(r[`${x}${k}`] ?? 0);
      const [type, good]: [DataType, number] =
        all === 0
          ? ["empty", 0]
          : n("i") + n("r") >= all * 0.8
            ? [n("r") > 0 ? "number" : "integer", n("i") + n("r")]
            : n("b") === all
              ? ["boolean", all]
              : n("d") + n("t") >= all * 0.8
                ? [n("t") > 0 ? "datetime" : "date", n("d") + n("t")]
                : ["text", all];
      columns.push({ name, type, missing: rows - all, other: all - good });
    });
  }
  return { columns, rows };
}
