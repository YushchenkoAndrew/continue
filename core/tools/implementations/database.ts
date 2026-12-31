import type { ContextItem, IDE, ToolExtras } from "../..";
import { ToolImpl } from ".";
import { DatabaseError, Step } from "../../database/driver";
import {
  compare,
  countText,
  keyText,
  looker,
  overview,
  performance,
  quality,
  statsText,
  tablesText,
  tableText,
} from "../../database/inspect";
import { Connection, DatabaseManager } from "../../database/manager";
import {
  compareSchemas,
  dependencies,
  MOST_OBJECTS,
  objects,
} from "../../database/objects";
import { forgetStructure } from "../../database/project/load";
import {
  isRead,
  oneStatement,
  quotedTable,
  reachesOut,
  showTable,
  SqlError,
  verbOf,
  withParams,
  writeFacts,
} from "../../database/sql";
import { limits } from "../../database/store";
import type {
  Cell,
  Column,
  DatabaseInfo,
  DatabaseProfile,
  TableDetails,
  TableRef,
} from "../../database/types";
import {
  isNumeric,
  many,
  rowsText,
  viewRows,
  withoutPrivate,
} from "../../datasets/show";
import { DatasetStore, distinct, saveQuery } from "../../datasets/store";
import { DataError, Dataset, DataView, Origin } from "../../datasets/types";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { maskSecrets, type DatabaseFacts } from "../approval/plan";
import type { PlanDraft } from "../approval/registry";
import { BuiltInToolNames } from "../builtIn";
import { getStringArg } from "../parseArgs";
import { budgetOf } from "./readBudget";

const manager = () => DatabaseManager.getInstance();
const MAX_STATEMENTS = 10;
/** Rows that go to the chat; the model gets fewer if they do not fit. */

export const wrong = (message: string) =>
  new ContinueError(ContinueErrorReason.InvalidArguments, message);

/** An expected problem, in one sentence and without a stack. */
export async function explained<T>(job: () => Promise<T>): Promise<T> {
  try {
    return await job();
  } catch (e) {
    if (e instanceof SqlError || e instanceof DataError) throw wrong(e.message);
    if (e instanceof DatabaseError)
      throw new ContinueError(
        e.why === "cancelled"
          ? ContinueErrorReason.Cancelled
          : e.why === "timeout"
            ? ContinueErrorReason.TimedOut
            : e.why === "syntax" || e.why === "missing"
              ? ContinueErrorReason.InvalidArguments
              : ContinueErrorReason.CommandExecutionFailed,
        e.message,
      );
    throw e;
  }
}

/** A model likes to send a list or an object as text. */
export function paramsOf(given: unknown): unknown {
  if (typeof given !== "string") return given;
  const s = given.trim();
  if (!s) return undefined;
  if (/^[[{]/.test(s))
    try {
      return JSON.parse(s);
    } catch {
      // then it is a value
    }
  return [given];
}

const item = (name: string, content: string, view?: DataView): ContextItem => ({
  name,
  description: "",
  content,
  ...(view && { view }),
});

export const addressOf = (p: DatabaseProfile) =>
  p.kind === "sqlite"
    ? (p.file ?? "")
    : `${p.host}:${p.port ?? 5432}${p.database ? `/${p.database}` : ""}`;

const connectionLine = (d: DatabaseInfo) =>
  `- ${d.name}: ${d.kind === "postgres" ? "PostgreSQL" : "SQLite"}, ${d.status.replace("-", " ")}${d.active ? ", active" : ""}, ${d.access === "write" ? "db_write is allowed (each change is approved by the user)" : "read-only"}${d.server ? `; ${d.server}` : ""}${d.error ? `; last error: ${d.error}` : ""}`;

export async function connected(c: Connection): Promise<ContextItem> {
  const tables = await c.driver.tables().catch(() => undefined);
  return item(
    c.profile.name,
    [
      `Connected to ${c.profile.name}: ${c.server}. It is the active connection.`,
      c.profile.access === "write"
        ? "db_query only reads. Changes go through db_write, and the user approves each one."
        : "Read-only: the user has not allowed changes on this connection.",
      ...(tables
        ? [
            `${tables.length} tables and views${tables.length > 0 ? `: ${tables.slice(0, 40).map(showTable).join(", ")}${tables.length > 40 ? " …" : ""}` : ""}.`,
          ]
        : []),
      "What the project calls these tables: db_project. Before SQL: db_schematic.",
    ].join("\n"),
  );
}

export const dbConnectImpl: ToolImpl = (args, extras) =>
  explained(async () => {
    const m = manager();
    if (args.disconnect) {
      const p = await m.find(extras.ide, String(args.disconnect));
      const was = await m.disconnect(p.id);
      return [
        item(
          "Databases",
          was ? `${p.name} is disconnected.` : `${p.name} was not connected.`,
        ),
      ];
    }
    if (args.file || args.connection) {
      const c = args.file
        ? await m.connectFile(extras.ide, String(args.file))
        : await m.connect(extras.ide, String(args.connection));
      return [await connected(c)];
    }
    const all = await m.list(extras.ide);
    return [
      item(
        "Databases",
        all.length === 0
          ? "No connection is set up. What the project is configured for: db_find_config. Or the user adds one in Settings → Databases (the password goes in there, never here). A SQLite file of the workspace: db_connect file=…"
          : `${all.map(connectionLine).join("\n")}${all.some((d) => d.status === "connected") ? "" : "\nNone is connected: db_connect connection=…"}`,
      ),
    ];
  });

/** The table that is meant: with its schema, or found in any of them. */
export async function tableOf(
  c: Connection,
  given: unknown,
): Promise<TableDetails> {
  if (typeof given !== "string" || !given.trim())
    throw wrong("`table` is missing.");
  const parts = given.replace(/"/g, "").trim().split(".");
  const ref: TableRef = {
    name: parts.at(-1)!,
    ...(parts.length > 1 && { schema: parts.at(-2) }),
  };
  const t = await c.driver.table(ref);
  if (t) return t;
  const all = await c.driver.tables();
  const same = all.filter(
    (x) => x.name.toLowerCase() === ref.name.toLowerCase(),
  );
  if (same.length === 1) return (await c.driver.table(same[0]))!;
  if (same.length > 1)
    throw wrong(
      `${ref.name} is in several schemas: ${same.map(showTable).join(", ")}. Name one with its schema.`,
    );
  const near = all
    .filter(
      (x) =>
        x.name.toLowerCase().includes(ref.name.toLowerCase().slice(0, 5)) ||
        ref.name.toLowerCase().includes(x.name.toLowerCase()),
    )
    .slice(0, 8);
  throw wrong(
    `${c.profile.name} has no table ${given}.${near.length > 0 ? ` Similar: ${near.map(showTable).join(", ")}.` : ` db_inspect what="tables" lists them.`}`,
  );
}

const LONG = new Set(["quality", "slow", "compare", "stats"]);
/** Which SQL is right here, in every answer about the structure. */
export const dialectOf = (c: Connection) =>
  c.profile.kind === "postgres" ? "PostgreSQL" : "SQLite";

export const dbInspectImpl: ToolImpl = (args, extras) =>
  explained(async () => {
    const what = String(args.what ?? "overview");
    const m = manager();
    if (what === "history") {
      const all = m.history().slice(0, 30);
      return [
        item(
          "Queries",
          all.length === 0
            ? "No query has run in this window."
            : all
                .map(
                  (r) =>
                    `${r.id} ${r.connection}${r.write ? " WRITE" : ""}: ${r.state}${r.ms !== undefined ? `, ${r.ms} ms` : ""}${r.rows !== undefined ? `, ${r.rows} rows` : ""}: ${r.sql.replace(/\s+/g, " ").slice(0, 200)}${r.error ? ` (${r.error.slice(0, 120)})` : ""}`,
                )
                .join("\n"),
        ),
      ];
    }
    const c = await m.current(extras.ide, args.connection);
    const schema = args.schema ? String(args.schema) : undefined;
    const look = (signal: AbortSignal, limit?: number) =>
      looker(c, { timeoutMs: limits().seconds * 1000, signal }, limit);
    const work = async (signal: AbortSignal): Promise<string> => {
      switch (what) {
        case "databases":
          return (await c.driver.databases()).join("\n");
        case "schemas":
          return (await c.driver.schemas())
            .map((s) => `${s.name}: ${s.tables} tables and views`)
            .join("\n");
        case "tables":
          return tablesText(await c.driver.tables(schema), args.search);
        case "table":
          return tableText(await tableOf(c, args.table));
        case "relationships": {
          const t = args.table ? await tableOf(c, args.table) : undefined;
          const keys = t
            ? [...t.foreignKeys, ...t.referencedBy]
            : await c.driver.foreignKeys(schema);
          return keys.length > 0
            ? keys.slice(0, 200).map(keyText).join("\n")
            : `No foreign keys are declared${t ? ` for ${showTable(t)}` : ""}. what="overview" also names columns that look like one.`;
        }
        case "stats":
          return args.table
            ? statsText(
                c,
                await tableOf(c, args.table),
                look(signal),
                args.exact === true,
              )
            : (await c.driver.tables(schema))
                .filter((t) => t.kind !== "view")
                .sort((a, b) => (b.count?.n ?? 0) - (a.count?.n ?? 0))
                .slice(0, 50)
                .map((t) => `${showTable(t)}: ${countText(t)}`)
                .join("\n");
        case "quality":
          return quality(c, await tableOf(c, args.table), look(signal));
        case "slow":
          return performance(c, look(signal));
        case "dependencies":
          return dependencies(c, await tableOf(c, args.table), look(signal));
        case "views":
        case "triggers":
        case "functions":
        case "sequences":
        case "constraints":
        case "types": {
          const name = args.name ?? args.table;
          const bare = name ? String(name).replace(/"/g, "").split(".") : [];
          return objects(c, what, look(signal, MOST_OBJECTS), {
            schema: schema ?? (bare.length > 1 ? bare.at(-2) : undefined),
            name: bare.at(-1),
          });
        }
        case "compare_schemas": {
          if (!args.with)
            throw wrong(
              "`with` is missing: the other schema, or connection:schema.",
            );
          const [first, ...rest] = String(args.with).split(":");
          const named = rest.length > 0;
          const other = named ? await m.current(extras.ide, first) : c;
          const b = (named ? rest.join(":") : first) || undefined;
          const a =
            schema ?? (c.profile.kind === "postgres" ? "public" : undefined);
          const side = async (x: Connection, sch: string | undefined) => {
            const tables = await x.driver.details(sch);
            if (tables.length === 0)
              throw wrong(
                `${x.profile.name} has no tables${sch ? ` in ${sch}` : ""}.`,
              );
            return {
              name: `${named ? `${x.profile.name}:` : ""}${sch ?? "main"}`,
              tables,
            };
          };
          return compareSchemas(await side(c, a), await side(other, b));
        }
        case "compare":
          if (!args.with) throw wrong("`with` is missing: the other table.");
          return compare(
            await tableOf(c, args.table),
            await tableOf(c, args.with),
            look(signal),
          );
        default:
          return overview(c, schema);
      }
    };
    // what reads tables has its turn, a record and can be stopped; the catalog is quick
    const text = LONG.has(what)
      ? (
          await m.run(
            c,
            {
              sql: `inspect ${what}${args.table ? ` ${args.table}` : ""}`,
              toolCallId: extras.toolCallId,
            },
            work,
          )
        ).result
      : await work(new AbortController().signal);
    return [
      item(
        `${c.profile.name}: ${what}${args.table ? ` ${args.table}` : ""}`,
        cut(`${dialectOf(c)}. ${text || "Nothing there."}`, extras),
      ),
    ];
  });

export function cut(text: string, extras: ToolExtras): string {
  const { text: t, shown } = linesWithin(
    text.split("\n"),
    budgetOf(extras).result,
  );
  const all = text.split("\n").length;
  return shown < all
    ? `${t}\n[${all - shown} more lines were left out: narrow it with schema, search or table]`
    : t;
}
function linesWithin(lines: string[], max: number) {
  const r = rowsText(
    [{ name: lines[0] }],
    lines.slice(1).map((l) => [l]),
    max,
  );
  // rowsText takes the bars and long lines apart, which is right for cells only
  return { text: lines.slice(0, r.shown + 1).join("\n"), shown: r.shown + 1 };
}

/** The rows for the model and for the chat. */
export function answer(
  o: {
    title: string;
    from: string;
    columns: Column[];
    rows: Cell[][];
    offset: number;
    /** How many there are, if that is known. */
    total?: number;
    more: boolean;
    ms: number;
    sql?: string;
    access?: "read-only";
    notes?: string[];
    /** What it is a result of: then charts, tables and other queries can take it by a name. */
    result?: Origin;
    /** The dataset that these rows are the beginning of. */
    set?: Dataset;
  },
  extras: Pick<ToolExtras, "config">,
): ContextItem {
  const safe = withoutPrivate(o.columns, o.rows);
  const notes = [
    ...(o.notes ?? []),
    ...(safe.hidden.length > 0
      ? [`The values of ${safe.hidden.join(", ")} are not shown.`]
      : []),
  ];
  const { text, shown } = rowsText(
    o.columns,
    safe.rows,
    budgetOf(extras).result * 0.8,
  );
  const n = o.rows.length;
  const range = (k: number) =>
    k === 0 ? "no rows" : `rows ${many(o.offset + 1)}-${many(o.offset + k)}`;
  const of =
    o.total !== undefined
      ? ` of ${many(o.total)}`
      : o.more
        ? ", there are more"
        : n > 0
          ? ", that is all"
          : "";
  const kept =
    o.result && n > 0
      ? DatasetStore.getInstance().remember({
          origin: o.result,
          columns: o.columns,
          rows: safe.rows,
          ...((o.more || o.offset > 0) && {
            partial: `only ${range(n)} of the query`,
          }),
        })
      : undefined;
  const data = kept
    ? { ...kept, rows: n }
    : o.set && { name: o.set.name, key: o.set.key, rows: o.set.rows };
  const rows = viewRows(safe.rows);
  const keys = distinct(o.columns.map((c) => c.name));
  const head = `${o.from}: ${range(shown)}${of}, ${o.ms} ms${kept ? `, kept as ${kept.name}` : ""}`;
  const more =
    shown < n || o.more
      ? [
          `[Not all of it: go on with offset=${o.offset + shown}, or filter, group or count in SQL${shown < n ? "; fewer columns show more rows" : ""}.]`,
        ]
      : [];
  return item(o.title, [head, text, ...notes, ...more].join("\n"), {
    kind: "table",
    title: o.title,
    from: o.from,
    columns: o.columns.map((c, i) => ({
      ...c,
      ...(keys[i] !== c.name && { key: keys[i] }),
      numeric: isNumeric(
        c.type,
        o.rows.map((r) => r[i]),
      ),
    })),
    rows,
    // a dataset has all rows, whatever part of it stands here
    shown: `${range(rows.length)}${of}`,
    ms: o.ms,
    ...(data && { data }),
    ...((o.more || n > rows.length) && { more: true }),
    ...(o.sql && { sql: maskSecrets(o.sql).text }),
    ...(o.access && { access: o.access }),
    ...(notes.length > 0 && { notes }),
  });
}

export const dbQueryImpl: ToolImpl = (args, extras) =>
  explained(async () => {
    const m = manager();
    const c = await m.current(extras.ide, args.connection);
    const { kind, name } = c.profile;
    const s = oneStatement(getStringArg(args, "sql"), kind);
    const verb = verbOf(s);
    if (!isRead(s))
      throw wrong(
        ["explain", "show", "pragma", "describe", "analyze"].includes(verb)
          ? `db_query takes a SELECT. ${verb === "explain" ? 'For a query plan give the SELECT and explain="plan".' : "What a table looks like is in db_inspect."}`
          : `db_query only reads, and ${verb.toUpperCase() || "this"} does not. If the user asked for the change, use db_write: the user sees and approves it.`,
      );
    const out = reachesOut(s);
    if (out)
      throw wrong(`${out} does more than read data and is not run from here.`);
    const { text, values } = withParams(s, paramsOf(args.params), kind);
    const most = limits();
    const timeoutMs = most.seconds * 1000;
    const { toolCallId } = extras;

    if (args.explain) {
      const run = args.explain === "analyze";
      const { result } = await m.run(
        c,
        { sql: `EXPLAIN ${run ? "ANALYZE " : ""}${text}`, toolCallId },
        (signal) => c.driver.explain(text, values, run, { timeoutMs, signal }),
      );
      return [item(`${name}: query plan`, cut(result, extras))];
    }
    if (args.save_as) {
      const { set, result } = await saveQuery(
        m,
        c,
        text,
        values,
        String(args.save_as),
        toolCallId,
      );
      const first = answer(
        {
          title: `${name} → ${set.name}`,
          from: name,
          columns: result.columns,
          rows: result.rows.slice(0, 5),
          offset: 0,
          total: result.rows.length,
          more: false,
          ms: result.ms,
          sql: text,
          access: "read-only",
          set,
          notes: [
            ...(set.partial
              ? [
                  `The dataset is NOT complete: ${set.partial}. The limit is in Settings → Databases.`,
                ]
              : []),
            ...set.issues,
          ],
        },
        extras,
      );
      return [
        {
          ...first,
          content: `Kept as the dataset ${set.name}: ${many(set.rows)} rows, ${set.columns.length} columns. Use it with data_query, data_analyze, data_chart and data_table. The first rows:\n${first.content}`,
        },
      ];
    }
    const limit = Math.min(most.rows, Math.max(1, Number(args.limit ?? 50)));
    const offset = Math.max(0, Number(args.offset ?? 0));
    const { result: r } = await m.run(
      c,
      { sql: text, toolCallId },
      (signal) =>
        c.driver.read(text, values, {
          limit,
          offset,
          timeoutMs,
          maxChars: 2_000_000,
          signal,
        }),
      (x) => x.rows.length,
    );
    const notes: string[] = [];
    if (r.tooBig) notes.push("The answer got too large and ends early.");
    if (Number(args.limit) > most.rows)
      notes.push(
        `The limit is ${most.rows} rows (Settings → Databases); save_as takes up to ${many(most.saved)}.`,
      );
    if (offset > 0 && !/\border\s+by\b/i.test(text))
      notes.push("Without ORDER BY the pages can overlap.");
    return [
      answer(
        {
          title: `${name}: query`,
          from: name,
          columns: r.columns,
          rows: r.rows,
          offset,
          more: r.more,
          ms: r.ms,
          sql: text,
          access: "read-only",
          notes,
          result: {
            kind: "query",
            connection: name,
            sql: text,
            ...(values.length > 0 && { values: JSON.stringify(values) }),
          },
        },
        extras,
      ),
    ];
  });

// ------------------------------------------------------------------ writing

/** What `db_write` with these arguments does, looked at but not done. */
export const planDbWrite = (args: any, ide: IDE): Promise<PlanDraft> =>
  explained(async () => {
    const c = await manager().current(ide, args.connection);
    const { profile, driver } = c;
    if (profile.access !== "write")
      throw new ContinueError(
        ContinueErrorReason.NotSupported,
        `${profile.name} is read-only. Only the user can allow changes, in Settings → Databases. Do not look for another way; tell the user what you wanted to change, with the SQL.`,
      );
    const given: any[] = Array.isArray(args.statements) ? args.statements : [];
    if (given.length === 0) throw wrong("`statements` is empty.");
    if (given.length > MAX_STATEMENTS)
      throw wrong(
        `At most ${MAX_STATEMENTS} statements at a time, so that the user can look at them.`,
      );
    // again, and not from memory: another database can be behind the same address by now
    const server = await driver.hello(5000);
    const steps: Step[] = [];
    const statements: DatabaseFacts["statements"][number][] = [];
    /** Tables that an earlier statement of the same call makes or changes. */
    const touched = new Set<string>();
    for (const [i, g] of given.entries()) {
      const at = given.length > 1 ? `Statement ${i + 1}: ` : "";
      try {
        const s = oneStatement(String(g?.sql ?? g ?? ""), profile.kind);
        // first what it is: a value that is missing in a SELECT is not the problem with it
        writeFacts(s, profile.kind);
        const out = reachesOut(s);
        if (out) throw wrong(`${out} is not run from here.`);
        const { text, values } = withParams(
          s,
          paramsOf(g?.params),
          profile.kind,
        );
        // of the text that runs: its condition has the numbers of the values
        const facts = writeFacts(
          oneStatement(text, profile.kind),
          profile.kind,
        );
        const target = showTable(facts.target);
        const warnings = [...facts.warnings];
        // without the changes of the statements before it, it cannot be looked at
        const depends = touched.has(target.toLowerCase());
        const rows =
          depends || facts.structure
            ? undefined
            : await driver.impact(
                text,
                values,
                facts.simple
                  ? { table: quotedTable(facts.target), where: facts.where }
                  : undefined,
              );
        if (
          !depends &&
          (facts.verb === "drop" || facts.verb === "truncate") &&
          !/index|view|schema|type|sequence/.test(facts.action)
        ) {
          const t = await driver.table(facts.target);
          const from = [
            ...new Set(t?.referencedBy.map((k) => showTable(k.from))),
          ].join(", ");
          const n = t?.count?.exact
            ? t.count.n
            : await driver
                .read(`SELECT count(*) FROM ${quotedTable(facts.target)}`, [], {
                  limit: 1,
                  timeoutMs: 3000,
                  maxChars: 100,
                })
                .then((r) => Number(r.rows[0][0]))
                .catch(() => undefined);
          if (t)
            warnings.push(
              `${target} has ${n === undefined ? countText(t) : `${many(n)} rows`}${from ? `, and ${from} point to it` : ""}.`,
            );
        }
        if (depends)
          warnings.push(
            "How many rows it changes is not known: it depends on a statement before it.",
          );
        touched.add(target.toLowerCase());
        steps.push({
          sql: text,
          values,
          ...(rows?.exact && { most: rows.rows }),
        });
        statements.push({
          sql: maskSecrets(text).text,
          values: values.map((v) =>
            v === null ? "NULL" : typeof v === "string" ? `'${v}'` : String(v),
          ),
          what: `${facts.action} ${target}`,
          ...(rows && { rows: { n: rows.rows, exact: rows.exact } }),
          warnings,
        });
      } catch (e) {
        if (at && e instanceof Error) e.message = at + e.message;
        throw e;
      }
    }
    const structure = statements.some((s) =>
      /^(Create|Alter|Drop)/.test(s.what),
    );
    return {
      tool: BuiltInToolNames.DbWrite,
      kind: "database",
      title: structure ? "Change the database" : "Change data",
      approve: statements.some((s) => s.warnings.length > 0)
        ? "Run it anyway"
        : "Run",
      run: {
        by: "database",
        connection: profile.id,
        server,
        address: addressOf(profile),
        steps,
      },
      shown: {
        database: {
          connection: profile.name,
          server,
          address: addressOf(profile),
          statements,
        },
        effects: [
          `${steps.length > 1 ? "All statements are" : "It is"} one transaction: if anything fails, nothing is changed.`,
        ],
        effectsKnown: true,
        notes: ["Triggers and cascades of the database can change more."],
      },
    };
  });

export const dbWriteImpl: ToolImpl = (_args, extras) =>
  explained(async () => {
    const run = extras.plan?.run;
    const shown = extras.plan?.shown;
    // there is no way here without the plan the user has seen
    if (run?.by !== "database" || !shown || !("database" in shown))
      throw new Error("Not run: the user has to approve this first.");
    const m = manager();
    const c = await m.current(extras.ide, run.connection);
    if (c.profile.access !== "write" || addressOf(c.profile) !== run.address)
      throw new Error("Not run: the connection is another one by now.");
    const facts = shown.database;
    const label = run.steps.map((s) => s.sql).join(";\n");
    try {
      const { result } = await m.run(
        c,
        { sql: label, write: true, toolCallId: extras.toolCallId },
        (signal) =>
          c.driver.write(
            run.steps.map((s) => ({ ...s, values: [...s.values] })),
            { timeoutMs: limits().seconds * 1000, signal },
          ),
        (r) => r.affected.reduce<number>((n, a) => n + (a ?? 0), 0),
      );
      forgetStructure(c);
      const lines = facts.statements.map(
        (s, i) =>
          `${s.what}: ${result.affected[i] === undefined ? "done" : `${many(result.affected[i]!)} rows`}`,
      );
      const back =
        result.returned &&
        withoutPrivate(result.returned.columns, result.returned.rows).rows;
      return [
        item(
          `${facts.connection}: changed`,
          [
            `Committed on ${facts.connection} in ${result.ms} ms.`,
            ...lines,
            ...(back
              ? [
                  "Returned:",
                  rowsText(
                    result.returned!.columns,
                    back,
                    budgetOf(extras).result / 2,
                  ).text,
                ]
              : []),
          ].join("\n"),
        ),
      ];
    } catch (e) {
      if (!(e instanceof DatabaseError) || /not known: look/.test(e.message))
        throw e;
      throw new DatabaseError(
        `Nothing was changed, the transaction was rolled back. ${e.message}`,
        e.why,
      );
    }
  });
