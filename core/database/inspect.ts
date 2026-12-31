/** What is worth knowing about a database or a table, from its catalog and a few bounded queries. */
import { isPrivate, many, size } from "../datasets/show";
import type { ReadOptions } from "./driver";
import type { Connection } from "./manager";
import { quoted, quotedTable, showTable } from "./sql";
import type {
  Cell,
  ForeignKey,
  TableDetails,
  TableRef,
  TableSummary,
} from "./types";

/** Rows that are looked at in a large table. */
const SAMPLE = 200_000;

export type Look = (sql: string, values?: unknown[]) => Promise<Cell[][]>;
export const looker =
  (
    c: Connection,
    o: Omit<ReadOptions, "limit" | "maxChars">,
    limit = 200,
  ): Look =>
  async (sql, values = []) =>
    (await c.driver.read(sql, values, { ...o, limit, maxChars: limit * 1000 }))
      .rows;

export const countText = (t: Pick<TableSummary, "count">) =>
  !t.count
    ? "rows not known"
    : `${t.count.exact ? "" : "about "}${many(t.count.n)} rows${t.count.exact ? "" : " (estimate)"}`;

export const keyText = (k: ForeignKey) =>
  `${showTable(k.from)}.${k.columns.join("+")} → ${showTable(k.to)}.${k.references.join("+")}${k.onDelete ? ` (on delete ${k.onDelete.toLowerCase()})` : ""}`;

const tableLine = (t: TableSummary) =>
  `${showTable(t)}${t.kind === "table" ? "" : ` [${t.kind}]`}: ${t.kind === "view" ? "" : `${countText(t)}, `}${t.columns} columns${t.bytes ? `, ${size(t.bytes)}` : ""}${t.comment ? ` — ${t.comment.slice(0, 120)}` : ""}`;

export function tablesText(
  tables: TableSummary[],
  search?: string,
  most = 60,
): string {
  const found = search
    ? tables.filter((t) =>
        showTable(t).toLowerCase().includes(search.toLowerCase()),
      )
    : tables;
  if (found.length === 0)
    return search
      ? `No table has "${search}" in its name; there are ${tables.length} tables.`
      : "There are no tables.";
  return [
    ...found.slice(0, most).map(tableLine),
    ...(found.length > most
      ? [`and ${found.length - most} more: narrow it with schema or search`]
      : []),
  ].join("\n");
}

export function tableText(t: TableDetails): string {
  return [
    tableLine(t),
    "Columns:",
    ...t.fields.map(
      (f) =>
        `  ${f.name} ${f.type}${f.key ? " primary key" : ""}${f.nullable ? "" : " not null"}${f.default ? ` default ${f.default}` : ""}${f.generated ? " generated" : ""}${f.comment ? ` — ${f.comment}` : ""}`,
    ),
    ...(t.foreignKeys.length > 0
      ? ["References:", ...t.foreignKeys.map((k) => `  ${keyText(k)}`)]
      : []),
    ...(t.referencedBy.length > 0
      ? ["Referenced by:", ...t.referencedBy.map((k) => `  ${keyText(k)}`)]
      : []),
    ...(t.indexes.length > 0
      ? [
          "Indexes:",
          ...t.indexes.map(
            (i) =>
              `  ${i.name} ${i.columns}${i.unique ? " unique" : ""}${i.note ? ` (${i.note})` : ""}`,
          ),
        ]
      : ["Indexes: none"]),
    ...(t.checks.length > 0
      ? ["Checks:", ...t.checks.map((c) => `  ${c}`)]
      : []),
  ].join("\n");
}

/** Columns that are called like the key of another table and have no foreign key: a guess, said as one. */
export function likelyKeys(
  tables: { t: TableSummary; columns: string[] }[],
  keys: ForeignKey[],
): string[] {
  const out: string[] = [];
  const known = new Set(
    keys.map((k) =>
      `${showTable(k.from)}.${k.columns.join("+")}`.toLowerCase(),
    ),
  );
  for (const { t, columns } of tables)
    for (const c of columns) {
      const base = /^(.+?)_?id$/i.exec(c)?.[1]?.toLowerCase();
      if (!base || known.has(`${showTable(t)}.${c}`.toLowerCase())) continue;
      const to = tables.find(
        (o) =>
          o.t !== t &&
          [base, `${base}s`, `${base}es`, base.replace(/y$/, "ies")].includes(
            o.t.name.toLowerCase(),
          ),
      );
      if (to)
        out.push(
          `${showTable(t)}.${c} → ${showTable(to.t)} (by its name only)`,
        );
    }
  return out;
}

/** The whole database on a page: tables, how they hang together, and which ones the others hang on. */
export async function overview(
  c: Connection,
  schema: string | undefined,
): Promise<string> {
  const [schemas, tables, keys] = await Promise.all([
    c.driver.schemas(),
    c.driver.tables(schema),
    c.driver.foreignKeys(schema),
  ]);
  const real = tables.filter((t) => t.kind !== "view");
  const inbound = new Map<string, number>();
  const outbound = new Map<string, number>();
  for (const k of keys) {
    if (showTable(k.to) !== showTable(k.from))
      inbound.set(showTable(k.to), (inbound.get(showTable(k.to)) ?? 0) + 1);
    outbound.set(showTable(k.from), (outbound.get(showTable(k.from)) ?? 0) + 1);
  }
  const central = [...inbound].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const largest = real
    .filter((t) => t.count)
    .sort((a, b) => b.count!.n - a.count!.n)
    .slice(0, 5);
  const links = real.filter(
    (t) => (outbound.get(showTable(t)) ?? 0) >= 2 && t.columns <= 5,
  );
  const guesses =
    real.length <= 60
      ? likelyKeys(
          await Promise.all(
            real.map(async (t) => ({
              t,
              columns:
                (await c.driver.table(t))?.fields.map((f) => f.name) ?? [],
            })),
          ),
          keys,
        )
      : [];
  const list = (title: string, rows: string[], most: number) =>
    rows.length === 0
      ? []
      : [
          title,
          ...rows.slice(0, most).map((r) => `  ${r}`),
          ...(rows.length > most ? [`  and ${rows.length - most} more`] : []),
        ];
  return [
    `Schemas: ${schemas.map((s) => `${s.name} (${s.tables} tables and views)`).join(", ")}`,
    "",
    ...list(
      `Tables and views${schema ? ` of ${schema}` : ""}:`,
      tables.map(tableLine),
      60,
    ),
    "",
    ...(keys.length > 0
      ? list("Foreign keys:", keys.map(keyText), 60)
      : ["Foreign keys: none are declared."]),
    ...list("Look like keys, but are not declared:", guesses, 20),
    "",
    ...(central.length > 0
      ? [
          `Most referenced: ${central.map(([t, n]) => `${t} (by ${n})`).join(", ")}`,
        ]
      : []),
    ...(largest.length > 0
      ? [
          `Largest: ${largest.map((t) => `${showTable(t)} (${countText(t)})`).join(", ")}`,
        ]
      : []),
    ...(links.length > 0
      ? [
          `Seem to link others (few columns, two or more keys): ${links.map(showTable).join(", ")}`,
        ]
      : []),
  ].join("\n");
}

const TEXT = /char|text|clob|citext|uuid/i;
const NUMBER = /int|numeric|decimal|real|double|float|money|serial/i;
const DATE = /date|timestamp/i;
/** Values that are the same for two things only by mistake. */
const SHOULD_DIFFER =
  /(^|_)(email|e_mail|sku|code|slug|username|login|phone|isbn|barcode|number|name)$/i;
const NOT_BELOW_ZERO =
  /(^|_)(price|amount|total|quantity|qty|count|stock|age|weight|cost|size)($|_)/i;

/**
 * Looks for what is usually wrong with data: missing values, empty texts, rows that occur twice,
 * different spellings, keys that lead nowhere, amounts below zero and dates in the future.
 */
export async function quality(
  c: Connection,
  t: TableDetails,
  look: Look,
): Promise<string> {
  const pg = c.profile.kind === "postgres";
  const table = quotedTable(t);
  const large = (t.count?.n ?? 0) > SAMPLE;
  const from = large
    ? `(SELECT * FROM ${table} LIMIT ${SAMPLE}) s`
    : `${table} s`;
  const cols = t.fields.slice(0, 60);
  const text = (n: string) => (pg ? `${quoted(n)}::text` : quoted(n));
  const found: string[] = [];
  const fine: string[] = [];
  const failed: string[] = [];
  const attempt = async (what: string, job: () => Promise<void>) => {
    try {
      await job();
    } catch (e) {
      if (/Cancelled/.test(String(e))) throw e;
      failed.push(
        `${what}: ${(e instanceof Error ? e.message : String(e)).slice(0, 120)}`,
      );
    }
  };
  let rows = 0;
  await attempt("missing values", async () => {
    const parts = cols.flatMap((f) => [
      `count(*) - count(${quoted(f.name)})`,
      TEXT.test(f.type)
        ? `sum(CASE WHEN trim(${text(f.name)}) = '' THEN 1 ELSE 0 END)`
        : "0",
    ]);
    const [r] = await look(`SELECT count(*), ${parts.join(", ")} FROM ${from}`);
    rows = Number(r[0]);
    let clean = 0;
    cols.forEach((f, i) => {
      const [none, blank] = [
        Number(r[1 + 2 * i] ?? 0),
        Number(r[2 + 2 * i] ?? 0),
      ];
      const share = (n: number) =>
        `${many(n)} of ${many(rows)} (${((100 * n) / rows).toFixed(1)}%)`;
      if (none > 0)
        found.push(
          `${f.name}: missing in ${share(none)}${none === rows ? ", never filled" : ""}`,
        );
      if (blank > 0) found.push(`${f.name}: empty text in ${share(blank)}`);
      if (none + blank === 0) clean++;
    });
    fine.push(`${clean} of ${cols.length} columns have a value in every row`);
  });
  if (rows === 0 && failed.length === 0)
    return `${showTable(t)} is empty: there is nothing to look at.`;

  const own = cols.filter((f) => !f.key && !f.generated);
  if (own.length > 0)
    await attempt("rows that occur twice", async () => {
      const list = own.map((f) => text(f.name)).join(", ");
      const [r] = await look(
        `SELECT count(*), sum(n) FROM (SELECT count(*) AS n FROM ${from} GROUP BY ${list} HAVING count(*) > 1) d`,
      );
      if (Number(r[0]) > 0)
        found.push(
          `${many(Number(r[1]) - Number(r[0]))} rows repeat another one in every column but the primary key (${many(Number(r[0]))} groups)`,
        );
      else fine.push("no row repeats another one");
    });
  const single = new Set(
    t.indexes
      .filter((i) => i.unique && !i.columns.includes(","))
      .map((i) => /\(\W?(\w+)/.exec(i.columns)?.[1]),
  );
  for (const f of own
    .filter(
      (x) =>
        TEXT.test(x.type) && SHOULD_DIFFER.test(x.name) && !isPrivate(x.name),
    )
    .slice(0, 8))
    await attempt(f.name, async () => {
      const v = `lower(trim(${text(f.name)}))`;
      const groups = await look(
        `SELECT min(${text(f.name)}), max(${text(f.name)}), count(*) FROM ${from} WHERE ${quoted(f.name)} IS NOT NULL AND trim(${text(f.name)}) <> '' GROUP BY ${v} HAVING count(*) > 1 ORDER BY count(*) DESC LIMIT 5`,
      );
      if (groups.length === 0)
        return void fine.push(`${f.name}: every value once`);
      const spelled = groups.filter((g) => g[0] !== g[1]);
      found.push(
        `${f.name}: the same value in several rows, for example ${groups
          .slice(0, 3)
          .map((g) => `${JSON.stringify(g[0])} × ${g[2]}`)
          .join(", ")}${
          spelled.length > 0
            ? `; with different spelling: ${spelled
                .slice(0, 2)
                .map(
                  (g) => `${JSON.stringify(g[0])} and ${JSON.stringify(g[1])}`,
                )
                .join(", ")}`
            : ""
        }${single.has(f.name) ? "" : " (no unique index prevents it)"}`,
      );
    });
  for (const k of t.foreignKeys.slice(0, 10))
    if (!pg && !k.references[0]?.includes(" "))
      await attempt(keyText(k), async () => {
        const on = k.columns
          .map((x, i) => `p.${quoted(k.references[i])} = s.${quoted(x)}`)
          .join(" AND ");
        const [r] = await look(
          `SELECT count(*), min(s.${quoted(k.columns[0])}) FROM ${from} WHERE ${k.columns.map((x) => `s.${quoted(x)} IS NOT NULL`).join(" AND ")} AND NOT EXISTS (SELECT 1 FROM ${quotedTable(k.to)} p WHERE ${on})`,
        );
        if (Number(r[0]) > 0)
          found.push(
            `${keyText(k)}: ${many(Number(r[0]))} rows point to nothing, for example ${JSON.stringify(r[1])}`,
          );
        else
          fine.push(
            `${k.columns.join("+")}: every key leads to a row of ${showTable(k.to)}`,
          );
      });
  for (const f of cols.filter((x) => !x.key).slice(0, 40)) {
    if (NUMBER.test(f.type) && NOT_BELOW_ZERO.test(f.name))
      await attempt(f.name, async () => {
        const [r] = await look(
          `SELECT count(*), min(${quoted(f.name)}) FROM ${from} WHERE ${quoted(f.name)} < 0`,
        );
        if (Number(r[0]) > 0)
          found.push(
            `${f.name}: below zero in ${many(Number(r[0]))} rows, the lowest is ${r[1]}`,
          );
      });
    if (!pg && (NUMBER.test(f.type) || DATE.test(f.type)))
      await attempt(f.name, async () => {
        const bad = NUMBER.test(f.type)
          ? `typeof(${quoted(f.name)}) = 'text'`
          : `typeof(${quoted(f.name)}) = 'text' AND date(${quoted(f.name)}) IS NULL`;
        const [r] = await look(
          `SELECT count(*), min(${quoted(f.name)}) FROM ${from} WHERE ${bad}`,
        );
        if (Number(r[0]) > 0)
          found.push(
            `${f.name}: ${many(Number(r[0]))} values are not of the type ${f.type}, for example ${JSON.stringify(r[1])}`,
          );
      });
    if (
      DATE.test(f.type) &&
      /creat|updat|order|paid|sent|sold|birth|visit|login/i.test(f.name)
    )
      await attempt(f.name, async () => {
        const [r] = await look(
          `SELECT count(*), max(${text(f.name)}) FROM ${from} WHERE ${quoted(f.name)} > ${pg ? "now() + interval '1 day'" : "date('now', '+1 day')"}`,
        );
        if (Number(r[0]) > 0)
          found.push(
            `${f.name}: in the future in ${many(Number(r[0]))} rows, the latest is ${r[1]}`,
          );
      });
  }
  return [
    `${showTable(t)}: ${large ? `the first ${many(SAMPLE)} rows as the database returned them, of ${countText(t)}; that is no random sample` : `all ${many(rows)} rows`}`,
    ...(found.length > 0
      ? ["Found:", ...found.map((f) => `  - ${f}`)]
      : ["Found: nothing that looks wrong"]),
    ...(fine.length > 0 ? ["In order:", ...fine.map((f) => `  - ${f}`)] : []),
    ...(failed.length > 0
      ? ["Could not be checked:", ...failed.map((f) => `  - ${f}`)]
      : []),
    "These are signs, not proof: whether a value is wrong depends on what it means here.",
  ].join("\n");
}

/** Keys without an index, tables that are read from end to end, and the slowest statements if the server keeps them. */
export async function performance(c: Connection, look: Look): Promise<string> {
  const keys = await c.driver.foreignKeys();
  const out: string[] = [];
  const seen = new Map<string, TableDetails>();
  const missing: string[] = [];
  for (const k of keys.slice(0, 100)) {
    const id = showTable(k.from);
    if (!seen.has(id)) seen.set(id, (await c.driver.table(k.from))!);
    const first = (columns: string) =>
      /\(\s*"?([^",)]+)/.exec(columns)?.[1]?.trim().toLowerCase();
    if (
      !seen
        .get(id)
        ?.indexes.some((i) => first(i.columns) === k.columns[0].toLowerCase())
    )
      missing.push(`${keyText(k)}: no index begins with ${k.columns[0]}`);
  }
  out.push(
    ...(missing.length > 0
      ? [
          "Foreign keys without an index (joins and deletes read the whole table):",
          ...missing.map((m) => `  ${m}`),
        ]
      : ["Every foreign key has an index."]),
  );
  if (c.profile.kind === "postgres") {
    const scans = await look(
      `SELECT schemaname || '.' || relname, seq_scan, seq_tup_read, coalesce(idx_scan, 0), n_live_tup, n_dead_tup, coalesce(greatest(last_analyze, last_autoanalyze)::date::text, 'never')
       FROM pg_stat_user_tables WHERE seq_tup_read > 100000 OR n_dead_tup > greatest(1000, n_live_tup / 5) ORDER BY seq_tup_read DESC LIMIT 10`,
    ).catch(() => []);
    if (scans.length > 0)
      out.push(
        "Tables that are read from end to end, or have many dead rows:",
        ...scans.map(
          (r) =>
            `  ${r[0]}: ${r[1]} full scans that read ${many(Number(r[2]))} rows, ${r[3]} index scans, ${many(Number(r[4]))} rows and ${many(Number(r[5]))} dead ones, analyzed ${r[6]}`,
        ),
      );
    const slow = await look(
      `SELECT round(mean_exec_time::numeric, 1), calls, left(regexp_replace(query, '\\s+', ' ', 'g'), 200) FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database()) ORDER BY total_exec_time DESC LIMIT 8`,
    ).catch(() => undefined);
    out.push(
      ...(slow
        ? [
            "Statements that took the most time (mean ms, calls):",
            ...slow.map((r) => `  ${r[0]} ms × ${r[1]}: ${r[2]}`),
          ]
        : [
            "The server keeps no statistics on statements (pg_stat_statements is not there or not allowed).",
          ]),
    );
  }
  out.push(
    'For one query: db_query with explain="plan", or explain="analyze" to run it and measure.',
  );
  return out.join("\n");
}

/** Whether two tables hold the same rows, over the columns they share. */
export async function compare(
  a: TableDetails,
  b: TableDetails,
  look: Look,
): Promise<string> {
  const other = new Map(b.fields.map((f) => [f.name.toLowerCase(), f]));
  const shared = a.fields.filter((f) => other.has(f.name.toLowerCase()));
  const only = (x: TableDetails, y: TableDetails) =>
    x.fields
      .filter(
        (f) =>
          !y.fields.some((g) => g.name.toLowerCase() === f.name.toLowerCase()),
      )
      .map((f) => f.name);
  if (shared.length === 0)
    return `${showTable(a)} and ${showTable(b)} have no column in common.`;
  const list = (t: TableDetails) =>
    `SELECT ${shared.map((f) => quoted(t === a ? f.name : other.get(f.name.toLowerCase())!.name)).join(", ")} FROM ${quotedTable(t)}`;
  const [[na, nb]] = await look(
    `SELECT (SELECT count(*) FROM ${quotedTable(a)}), (SELECT count(*) FROM ${quotedTable(b)})`,
  );
  const left = async (x: TableDetails, y: TableDetails) => {
    const diff = `${list(x)} EXCEPT ${list(y)}`;
    const [[n]] = await look(`SELECT count(*) FROM (${diff}) d`);
    const some =
      Number(n) > 0 ? await look(`SELECT * FROM (${diff}) d LIMIT 3`) : [];
    return `Different rows only in ${showTable(x)}: ${many(Number(n))}${
      some.length > 0
        ? `, for example\n${some
            .map(
              (r) =>
                `  ${r
                  .map((v, i) =>
                    isPrivate(shared[i].name) && v !== null
                      ? "[hidden]"
                      : String(v),
                  )
                  .join(" | ")
                  .slice(0, 300)}`,
            )
            .join("\n")}`
        : ""
    }`;
  };
  return [
    `${showTable(a)}: ${many(Number(na))} rows, ${showTable(b)}: ${many(Number(nb))} rows`,
    `Compared over: ${shared.map((f) => f.name).join(", ")}`,
    ...(only(a, b).length > 0
      ? [`Columns only in ${showTable(a)}: ${only(a, b).join(", ")}`]
      : []),
    ...(only(b, a).length > 0
      ? [`Columns only in ${showTable(b)}: ${only(b, a).join(", ")}`]
      : []),
    await left(a, b),
    await left(b, a),
    "A row that is there twice counts once here; compare the numbers of rows as well.",
  ].join("\n");
}

/** Statistics of a table without reading it: from the catalog where there is one. */
export async function statsText(
  c: Connection,
  t: TableDetails,
  look: Look,
  exact: boolean,
): Promise<string> {
  const out = [tableLine(t)];
  if (exact && !t.count?.exact) {
    const [[n]] = await look(`SELECT count(*) FROM ${quotedTable(t)}`);
    out.push(`Counted: ${many(Number(n))} rows (exact)`);
  }
  if (c.profile.kind === "postgres") {
    const rows = await look(
      "SELECT attname, null_frac, n_distinct FROM pg_stats WHERE schemaname = $1 AND tablename = $2 ORDER BY 1",
      [t.schema, t.name],
    );
    out.push(
      ...(rows.length > 0
        ? [
            "From the statistics of the server (estimates):",
            ...rows.map(
              (r) =>
                `  ${r[0]}: ${(Number(r[1]) * 100).toFixed(0)}% missing, ${Number(r[2]) < 0 ? `${(-Number(r[2]) * 100).toFixed(0)}% of the rows are different` : `about ${many(Number(r[2]))} different values`}`,
            ),
          ]
        : [
            "The server has no statistics on it yet (ANALYZE was never run, or they are not visible to this account).",
          ]),
    );
  }
  return out.join("\n");
}

export type { TableRef };
