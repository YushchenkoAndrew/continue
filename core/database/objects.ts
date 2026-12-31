/**
 * What there is in a database besides tables, asked for with the database's own SQL: views,
 * triggers, functions, sequences, constraints, types, and what hangs on a table. Nothing here is
 * written by a model.
 */
import { many } from "../datasets/show";
import type { Look } from "./inspect";
import type { Connection } from "./manager";
import { showTable } from "./sql";
import type { TableDetails, TableRef } from "./types";

export const OBJECTS = [
  "views",
  "triggers",
  "functions",
  "sequences",
  "constraints",
  "types",
  "dependencies",
] as const;
/** As many as the caller lets a query return. */
export const MOST_OBJECTS = 1000;
export type ObjectKind = (typeof OBJECTS)[number];

const OWN = "n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'";
/** What an extension brought is not of this database. */
const NOT_EXTENSION = (oid: string) =>
  `NOT EXISTS (SELECT 1 FROM pg_depend x WHERE x.objid = ${oid} AND x.deptype = 'e')`;
const clip = (s: unknown, n = 300) => {
  const t = String(s ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > n ? `${t.slice(0, n)} …` : t;
};

/** 3.44.2 is at least 3.37 */
export function atLeast(version: string, wanted: string): boolean {
  const [a, b] = [version, wanted].map((v) => v.split(".").map(Number));
  for (let i = 0; i < b.length; i++)
    if ((a[i] ?? 0) !== b[i]) return (a[i] ?? 0) > b[i];
  return true;
}

interface Asked {
  schema?: string;
  /** One object, with its whole definition. */
  name?: string;
}

export async function objects(
  c: Connection,
  kind: Exclude<ObjectKind, "dependencies">,
  look: Look,
  o: Asked,
): Promise<string> {
  const lines =
    c.profile.kind === "postgres"
      ? await inPostgres(kind, look, o)
      : await inSqlite(kind, look, o);
  if (lines.length > 0)
    return [
      ...lines,
      ...(lines.length >= MOST_OBJECTS
        ? [`Only the first ${MOST_OBJECTS}: narrow it with schema or name.`]
        : []),
    ].join("\n");
  return o.name
    ? `There is no ${kind.replace(/s$/, "")} "${o.name}".`
    : `There are no ${kind}${o.schema ? ` in ${o.schema}` : ""}.`;
}

async function inPostgres(
  kind: Exclude<ObjectKind, "dependencies">,
  look: Look,
  { schema, name }: Asked,
): Promise<string[]> {
  const on = [schema ?? null, name ?? null];
  const WHERE = (n: string) =>
    `${OWN} AND ($1::text IS NULL OR n.nspname = $1) AND ($2::text IS NULL OR ${n} = $2)`;
  switch (kind) {
    case "views":
      return (
        await look(
          `SELECT n.nspname || '.' || c.relname, c.relkind::text, pg_get_viewdef(c.oid, true), obj_description(c.oid, 'pg_class')
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('v','m') AND ${WHERE("c.relname")} AND ${NOT_EXTENSION("c.oid")} ORDER BY 1`,
          on,
        )
      ).map(
        (r) =>
          `${r[0]}${r[1] === "m" ? " [materialized]" : ""}${r[3] ? ` — ${r[3]}` : ""}: ${name ? `\n${r[2]}` : clip(r[2], 160)}`,
      );
    case "triggers":
      return (
        await look(
          `SELECT n.nspname || '.' || c.relname, t.tgname, pg_get_triggerdef(t.oid, true), t.tgenabled::text
           FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE NOT t.tgisinternal AND ${OWN} AND ($1::text IS NULL OR n.nspname = $1) AND ($2::text IS NULL OR $2 IN (t.tgname, c.relname)) ORDER BY 1, 2`,
          on,
        )
      ).map(
        (r) =>
          `${r[1]} on ${r[0]}${r[3] === "D" ? " [disabled]" : ""}: ${clip(r[2], 400)}`,
      );
    case "functions":
      return (
        await look(
          `SELECT n.nspname || '.' || p.proname, p.prokind::text, pg_get_function_identity_arguments(p.oid), pg_get_function_result(p.oid), l.lanname, p.provolatile::text,
             CASE WHEN $2::text IS NOT NULL AND p.prokind IN ('f','p') THEN pg_get_functiondef(p.oid) END, obj_description(p.oid, 'pg_proc')
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
           WHERE ${WHERE("p.proname")} AND ${NOT_EXTENSION("p.oid")} ORDER BY 1, 3`,
          on,
        )
      ).map((r) => {
        const what =
          { p: "procedure", a: "aggregate", w: "window function" }[
            String(r[1])
          ] ?? "function";
        const changes = r[5] === "v" ? ", can change data" : "";
        return `${r[0]}(${r[2]})${r[3] ? ` → ${r[3]}` : ""} [${what}, ${r[4]}${changes}]${r[7] ? ` — ${r[7]}` : ""}${r[6] ? `\n${r[6]}` : ""}`;
      });
    case "sequences":
      return (
        await look(
          `SELECT n.nspname || '.' || c.relname, format_type(s.seqtypid, NULL), s.seqstart::text, s.seqincrement::text, s.seqmax::text, pg_sequence_last_value(c.oid)::text,
             (SELECT d.refobjid::regclass::text || '.' || a.attname FROM pg_depend d JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
              WHERE d.objid = c.oid AND d.deptype IN ('a','i') AND d.refobjsubid > 0 LIMIT 1)
           FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${WHERE("c.relname")} ORDER BY 1`,
          on,
        )
      ).map(
        (r) =>
          `${r[0]} ${r[1]}: ${r[5] === null ? "not used yet" : `last ${r[5]}`}, from ${r[2]} by ${r[3]}, up to ${r[4]}${r[6] ? `, for ${r[6]}` : ""}`,
      );
    case "constraints":
      return (
        await look(
          `SELECT n.nspname || '.' || c.relname, k.conname, k.contype::text, pg_get_constraintdef(k.oid, true), k.convalidated
           FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE ${WHERE("c.relname")} AND k.conparentid = 0 ORDER BY 1, position(k.contype::text in 'pufcx'), 2`,
          on,
        )
      ).map(
        (r) =>
          `${r[0]}: ${r[1]} ${clip(r[3], 400)}${r[4] === false ? " [not checked for older rows]" : ""}`,
      );
    case "types":
      return (
        await look(
          `SELECT n.nspname || '.' || t.typname, t.typtype::text, (SELECT string_agg(e.enumlabel, ', ' ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid),
             CASE WHEN t.typtype = 'd' THEN format_type(t.typbasetype, t.typtypmod) END
           FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typtype IN ('e','d') AND ${WHERE("t.typname")} AND ${NOT_EXTENSION("t.oid")} ORDER BY 1`,
          on,
        )
      ).map((r) =>
        r[1] === "e" ? `${r[0]} enum: ${r[2]}` : `${r[0]} domain of ${r[3]}`,
      );
  }
}

async function inSqlite(
  kind: Exclude<ObjectKind, "dependencies">,
  look: Look,
  { name }: Asked,
): Promise<string[]> {
  const named = (type: string) =>
    look(
      `SELECT name, tbl_name, sql FROM sqlite_schema WHERE type = '${type}'${name ? " AND (name = ?1 COLLATE NOCASE OR tbl_name = ?1 COLLATE NOCASE)" : ""} ORDER BY name`,
      name ? [name] : [],
    );
  switch (kind) {
    case "views":
      return (await named("view")).map(
        (r) => `${r[0]}: ${name ? `\n${r[2]}` : clip(r[2], 160)}`,
      );
    case "triggers":
      return (await named("trigger")).map(
        (r) => `${r[0]} on ${r[1]}: ${clip(r[2], 400)}`,
      );
    case "sequences": {
      const [has] = await look(
        "SELECT count(*) FROM sqlite_schema WHERE name = 'sqlite_sequence'",
      );
      return Number(has[0]) === 0
        ? []
        : (
            await look("SELECT name, seq FROM sqlite_sequence ORDER BY name")
          ).map((r) => `${r[0]} (AUTOINCREMENT): last ${r[1]}`);
    }
    case "constraints": {
      const [[version]] = await look("SELECT sqlite_version()");
      const flags = atLeast(String(version), "3.37")
        ? new Map(
            (
              await look(
                "SELECT name, wr, strict FROM pragma_table_list WHERE schema = 'main'",
              )
            ).map((r) => [
              String(r[0]),
              `${r[1] ? " WITHOUT ROWID" : ""}${r[2] ? " STRICT" : ""}`,
            ]),
          )
        : new Map<string, string>();
      return (await named("table"))
        .filter((r) => !String(r[0]).startsWith("sqlite_"))
        .map(
          (r) => `${r[0]}${flags.get(String(r[0])) ?? ""}: ${clip(r[2], 900)}`,
        );
    }
    case "functions":
      return [
        "SQLite keeps no functions in the file; the program that opens it defines its own.",
      ];
    case "types":
      return [
        "SQLite has no types of its own: a column has an affinity (INTEGER, TEXT, REAL, NUMERIC, BLOB), and a value of another type can stand in it.",
      ];
  }
}

/** What refers to a table, and what it needs itself. */
export async function dependencies(
  c: Connection,
  t: TableDetails,
  look: Look,
): Promise<string> {
  const list = (title: string, rows: string[]) =>
    rows.length > 0 ? [title, ...rows.map((r) => `  ${r}`)] : [];
  const to = [...new Set(t.foreignKeys.map((k) => showTable(k.to)))];
  const from = [...new Set(t.referencedBy.map((k) => showTable(k.from)))];
  const { views, functions } =
    c.profile.kind === "postgres"
      ? await usersInPostgres(t, look)
      : await usersInSqlite(t, look);
  const triggers = await objects(c, "triggers", look, {
    schema: t.schema,
    name: t.name,
  });
  const out = [
    ...list("Needs (foreign keys):", to),
    ...list("Is needed by (foreign keys):", from),
    ...list("Views that read it:", views),
    ...list(
      "Triggers:",
      triggers.startsWith("There is no") ? [] : triggers.split("\n"),
    ),
    ...list("Functions whose text names it (may be another one):", functions),
  ];
  return out.length > 0
    ? [showTable(t), ...out].join("\n")
    : `Nothing in the database depends on ${showTable(t)}, and it depends on nothing. Code outside of the database is not looked at here (db_project).`;
}

async function usersInPostgres(t: TableRef, look: Look) {
  const on = [t.schema, t.name];
  const [views, functions] = await Promise.all([
    look(
      `SELECT DISTINCT vn.nspname || '.' || v.relname FROM pg_depend d JOIN pg_rewrite r ON r.oid = d.objid JOIN pg_class v ON v.oid = r.ev_class JOIN pg_namespace vn ON vn.oid = v.relnamespace
       JOIN pg_class c ON c.oid = d.refobjid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE d.classid = 'pg_rewrite'::regclass AND n.nspname = $1 AND c.relname = $2 AND v.oid <> c.oid ORDER BY 1`,
      on,
    ),
    look(
      `SELECT n.nspname || '.' || p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE ${OWN} AND ${NOT_EXTENSION("p.oid")} AND p.prosrc ~* ('\\m' || $1 || '\\M') ORDER BY 1`,
      [t.name],
    ),
  ]);
  return {
    views: views.map((r) => String(r[0])),
    functions: functions.map((r) => String(r[0])),
  };
}

async function usersInSqlite(t: TableRef, look: Look) {
  const word = new RegExp(
    `(?<![\\w$])${t.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w$])`,
    "i",
  );
  const views = (
    await look("SELECT name, sql FROM sqlite_schema WHERE type = 'view'")
  ).filter((r) => word.test(String(r[1])));
  return { views: views.map((r) => String(r[0])), functions: [] };
}

// ------------------------------------------------------------------ two schemas

const short = (type: string) => type.toLowerCase().replace(/\s+/g, " ").trim();

/** Structure against structure, by names. No rows are read. */
export function compareSchemas(
  a: { name: string; tables: TableDetails[] },
  b: { name: string; tables: TableDetails[] },
): string {
  const real = (l: TableDetails[]) => l.filter((t) => t.kind !== "view");
  const by = (l: TableDetails[]) =>
    new Map(real(l).map((t) => [t.name.toLowerCase(), t]));
  const [ma, mb] = [by(a.tables), by(b.tables)];
  const only = (x: Map<string, TableDetails>, y: Map<string, TableDetails>) =>
    [...x].filter(([n]) => !y.has(n)).map(([, t]) => t.name);
  const out: string[] = [];
  const [oa, ob] = [only(ma, mb), only(mb, ma)];
  if (oa.length > 0) out.push(`Tables only in ${a.name}: ${oa.join(", ")}`);
  if (ob.length > 0) out.push(`Tables only in ${b.name}: ${ob.join(", ")}`);
  let same = 0;
  for (const [n, x] of ma) {
    const y = mb.get(n);
    if (!y) continue;
    const diff: string[] = [];
    const cols = new Map(y.fields.map((f) => [f.name.toLowerCase(), f]));
    for (const f of x.fields) {
      const g = cols.get(f.name.toLowerCase());
      cols.delete(f.name.toLowerCase());
      if (!g) diff.push(`column ${f.name} (${f.type}) only in ${a.name}`);
      else {
        if (short(f.type) !== short(g.type))
          diff.push(`${f.name}: ${f.type} and ${g.type}`);
        if (f.nullable !== g.nullable)
          diff.push(
            `${f.name}: may be NULL only in ${f.nullable ? a.name : b.name}`,
          );
        if ((f.default ?? "") !== (g.default ?? ""))
          diff.push(
            `${f.name}: default ${f.default ?? "none"} and ${g.default ?? "none"}`,
          );
        if ((f.key ?? 0) !== (g.key ?? 0))
          diff.push(`${f.name}: another primary key`);
      }
    }
    for (const g of cols.values())
      diff.push(`column ${g.name} (${g.type}) only in ${b.name}`);
    const sets: [string, (t: TableDetails) => string[]][] = [
      [
        "foreign key",
        (t) =>
          t.foreignKeys.map(
            (k) =>
              `${k.columns.join("+")} → ${k.to.name}.${k.references.join("+")}${k.onDelete ? ` on delete ${k.onDelete}` : ""}`,
          ),
      ],
      ["unique", (t) => t.uniques.map((u) => [...u].sort().join("+"))],
      [
        "index",
        (t) =>
          t.indexes
            .filter((i) => !i.unique)
            .map((i) => i.columns.replace(/^btree /, "")),
      ],
    ];
    for (const [what, of] of sets) {
      const [sa, sb] = [new Set(of(x)), new Set(of(y))];
      for (const s of sa)
        if (!sb.has(s)) diff.push(`${what} ${s} only in ${a.name}`);
      for (const s of sb)
        if (!sa.has(s)) diff.push(`${what} ${s} only in ${b.name}`);
    }
    if (diff.length === 0) same++;
    else out.push(`${x.name}:`, ...diff.map((d) => `  - ${d}`));
  }
  return [
    `${a.name}: ${many(ma.size)} tables, ${b.name}: ${many(mb.size)} tables; ${same} are the same in columns, types, defaults, keys and indexes`,
    ...(out.length > 0 ? out : ["No difference was found."]),
    "Compared by names; a renamed table or column shows as one missing on each side. Views, triggers, functions and rows are not compared.",
  ].join("\n");
}
