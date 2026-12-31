/**
 * Statistics over a dataset, worked out in SQLite over all of its rows. Only values that are numbers
 * count in calculations: missing ones and text are left out, and how many that were is said. Each
 * result says how it was calculated.
 */
import { quoted } from "../database/sql";
import type { Cell } from "../database/types";
import { DatasetStore } from "./store";
import { DataColumn, DataError, Dataset } from "./types";

export interface Analysis {
  title: string;
  columns: { name: string; numeric?: boolean }[];
  rows: Cell[][];
  /** Numbers for the whole, in a line each. */
  facts?: string[];
  /** How it was calculated. */
  how: string;
  notes: string[];
  /** Rows that there are besides those here. */
  left?: number;
}

export interface AnalyzeArgs {
  operation: string;
  columns?: string[];
  by?: string;
  where?: string;
  value?: string;
  date?: string;
  unit?: string;
  metric?: string;
  method?: string;
  limit?: number;
  toolCallId?: string;
}

const q = quoted;
export const isNumeric = (c: DataColumn) =>
  c.type === "integer" || c.type === "number";
/** The value where it is a number, else NULL, which SQLite leaves out by itself. */
const num = (c: string) =>
  `CASE WHEN typeof(${q(c)}) IN ('integer','real') THEN ${q(c)} END`;

export const round = (v: unknown): Cell => {
  if (v === null || v === undefined) return null;
  if (typeof v !== "number") return v as Cell;
  if (!Number.isFinite(v)) return null;
  return Number.isInteger(v) ? v : Number(v.toPrecision(6));
};

export function columnOf(set: Dataset, name: string): DataColumn {
  const c = set.columns.find(
    (x) => x.name.toLowerCase() === name.trim().toLowerCase(),
  );
  if (c) return c;
  throw new DataError(
    `${set.name} has no column "${name}". It has: ${set.columns
      .slice(0, 40)
      .map((x) => x.name)
      .join(", ")}.`,
  );
}

function numericOf(
  set: Dataset,
  names: string[] | undefined,
  most: number,
): DataColumn[] {
  if (names?.length) {
    const list = names.map((n) => columnOf(set, n));
    const text = list.find((c) => !isNumeric(c));
    if (text)
      throw new DataError(
        `${text.name} is ${text.type === "empty" ? "empty" : `of the type ${text.type}`}, not numeric. Convert it with data_query first, for example CAST(replace(${q(text.name)}, ',', '.') AS REAL).`,
      );
    return list;
  }
  // a number that only names a row is nothing to calculate with
  const list = set.columns.filter(
    (c) => isNumeric(c) && !/(^|_)id$/i.test(c.name),
  );
  if (list.length === 0)
    throw new DataError(`${set.name} has no numeric columns.`);
  return list.slice(0, most);
}

/** `where` as a part of the query; only one expression can stand there. */
function condition(where: string | undefined): string {
  if (!where?.trim()) return "1";
  if (/;|--|\/\*/.test(where.replace(/'(?:[^']|'')*'/g, "")))
    throw new DataError(
      "where is one condition, like amount > 0 AND region = 'EU'.",
    );
  let depth = 0;
  for (const c of where.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"/g, "")) {
    if (c === "(") depth++;
    if (c === ")" && --depth < 0) break;
  }
  if (depth !== 0) throw new DataError("The brackets in where do not match.");
  return `(${where})`;
}

const QUANTILES = [0.05, 0.25, 0.5, 0.75, 0.95];
/** Between the two values it falls on, in proportion, as in Excel (PERCENTILE.INC) and NumPy. */
const quantile = (p: number) => {
  const at = `((n - 1) * ${p})`;
  const lo = `CAST(${at} AS INTEGER)`;
  return `sum(CASE WHEN r - 1 = ${lo} THEN x * (1 - (${at} - ${lo})) WHEN r - 2 = ${lo} THEN x * (${at} - ${lo}) ELSE 0 END)`;
};

const summarySql = (
  table: string,
  c: string,
  by: string | undefined,
  where: string,
) => `
  WITH _v AS (
    SELECT ${by ? q(by) : "1"} AS g, ${num(c)} AS x FROM ${q(table)} WHERE ${where}
  ), _o AS (
    SELECT g, x, avg(x) OVER (PARTITION BY g) AS m, count(x) OVER (PARTITION BY g) AS n,
      row_number() OVER (PARTITION BY g ORDER BY x) AS r
    FROM _v WHERE x IS NOT NULL
  )
  SELECT g, max(n) AS n, sum(x) AS total, max(m) AS mean, min(x) AS low, max(x) AS high,
    CASE WHEN max(n) > 1 THEN sqrt(sum((x - m) * (x - m)) / (max(n) - 1)) END AS sd,
    ${QUANTILES.map((p, i) => `${quantile(p)} AS q${i}`).join(", ")}
  FROM _o GROUP BY g`;

const HOW_SUMMARY =
  "Over the values that are numbers. sd: standard deviation of a sample (n − 1); its square is the variance. Percentiles: between the two nearest values in proportion (as Excel PERCENTILE.INC and NumPy).";

type Op = (
  store: DatasetStore,
  set: Dataset,
  a: AnalyzeArgs,
) => Promise<Analysis>;

const summary: Op = async (store, set, a) => {
  const cols = numericOf(set, a.columns, 25);
  const by = a.by ? columnOf(set, a.by).name : undefined;
  const where = condition(a.where);
  const rows: Cell[][] = [];
  const notes: string[] = [];
  const limit = a.limit ?? 30;
  let left = 0;
  for (const c of cols) {
    const all = await store.ask(
      `${summarySql(set.name, c.name, by, where)} ORDER BY n DESC, g LIMIT ${limit + 1}`,
      [],
      a.toolCallId,
    );
    if (all.length > limit) {
      const [r] = await store.ask(
        `SELECT count(DISTINCT ${q(by!)}) AS n FROM ${q(set.name)} WHERE ${where}`,
      );
      left = Number(r.n) - limit;
    }
    for (const r of all.slice(0, limit))
      rows.push([
        c.name,
        ...(by ? [r.g] : []),
        r.n,
        ...[
          r.total,
          r.mean,
          r.q2,
          r.sd,
          r.low,
          r.q0,
          r.q1,
          r.q3,
          r.q4,
          r.high,
        ].map(round),
      ]);
    if (all.length === 0) notes.push(`${c.name}: no numbers in these rows.`);
    if (c.other > 0)
      notes.push(
        `${c.name}: ${c.other} values are no numbers and were left out.`,
      );
    if (c.missing > 0 && !a.where)
      notes.push(`${c.name}: ${c.missing} of ${set.rows} are missing.`);
  }
  return {
    title: `Summary of ${set.name}${by ? ` by ${by}` : ""}`,
    columns: [
      "column",
      ...(by ? [by] : []),
      "n",
      "sum",
      "mean",
      "median",
      "sd",
      "min",
      "p5",
      "p25",
      "p75",
      "p95",
      "max",
    ].map((name) => ({ name, numeric: name !== "column" && name !== by })),
    rows,
    how: HOW_SUMMARY,
    notes,
    left: Math.max(0, left),
  };
};

const frequency: Op = async (store, set, a) => {
  const cols = (a.columns?.length ? a.columns : a.by ? [a.by] : []).map(
    (n) => columnOf(set, n).name,
  );
  if (cols.length === 0)
    throw new DataError("columns is missing: whose values are to be counted?");
  const where = condition(a.where);
  const limit = a.limit ?? 20;
  const list = cols.map(q).join(", ");
  const rows = await store.ask(
    `SELECT ${cols.map((c, i) => `${q(c)} AS c${i}`).join(", ")}, count(*) AS n, sum(count(*)) OVER () AS total, count(*) OVER () AS different
     FROM ${q(set.name)} WHERE ${where} GROUP BY ${list} ORDER BY n DESC, ${list} LIMIT ${limit}`,
    [],
    a.toolCallId,
  );
  const total = Number(rows[0]?.total ?? 0);
  return {
    title: `How often: ${cols.join(", ")}`,
    columns: [
      ...cols.map((name) => ({ name })),
      { name: "count", numeric: true },
      { name: "share %", numeric: true },
    ],
    rows: rows.map((r) => [
      ...cols.map((_, i) => r[`c${i}`]),
      r.n,
      round((100 * r.n) / total),
    ]),
    facts: [`${total} rows, ${rows[0]?.different ?? 0} different values`],
    how: "Rows with the same value, missing ones as NULL; share of all rows that were looked at.",
    notes: [],
    left: Math.max(0, Number(rows[0]?.different ?? 0) - rows.length),
  };
};

const missing: Op = async (store, set, a) => {
  const cols = a.columns?.length
    ? a.columns.map((n) => columnOf(set, n))
    : set.columns;
  const where = condition(a.where);
  const out: Cell[][] = [];
  for (let i = 0; i < cols.length; i += 100) {
    const some = cols.slice(i, i + 100);
    const [r] = await store.ask(
      `SELECT count(*) AS n, ${some
        .map(
          (c, k) =>
            `sum(${q(c.name)} IS NULL) AS m${k}, sum(typeof(${q(c.name)}) = 'text' AND trim(${q(c.name)}) = '') AS b${k}`,
        )
        .join(", ")} FROM ${q(set.name)} WHERE ${where}`,
      [],
      a.toolCallId,
    );
    some.forEach((c, k) => {
      const m = Number(r[`m${k}`] ?? 0);
      const b = Number(r[`b${k}`] ?? 0);
      if (m + b > 0)
        out.push([c.name, m, b, round((100 * (m + b)) / Number(r.n))]);
    });
  }
  const [any] = await store.ask(
    `SELECT count(*) AS n, sum(${cols
      .slice(0, 200)
      .map((c) => `${q(c.name)} IS NULL`)
      .join(" OR ")}) AS some FROM ${q(set.name)} WHERE ${where}`,
  );
  out.sort((x, y) => Number(y[3]) - Number(x[3]));
  return {
    title: `Missing values in ${set.name}`,
    columns: [
      { name: "column" },
      { name: "missing", numeric: true },
      { name: "only spaces", numeric: true },
      { name: "share %", numeric: true },
    ],
    rows: out,
    facts: [
      `${any.some ?? 0} of ${any.n} rows have at least one missing value`,
      `${cols.length - out.length} of ${cols.length} columns have none`,
    ],
    how: "Missing: no value at all, or in a numeric column a word for it like NA.",
    notes: [],
  };
};

const duplicates: Op = async (store, set, a) => {
  const cols = (
    a.columns?.length ? a.columns.map((n) => columnOf(set, n)) : set.columns
  ).map((c) => c.name);
  const where = condition(a.where);
  const limit = a.limit ?? 10;
  const list = cols.map(q).join(", ");
  const groups = `SELECT ${list}, count(*) AS times, min(rowid) AS first_row FROM ${q(set.name)} WHERE ${where} GROUP BY ${list} HAVING count(*) > 1`;
  const [all] = await store.ask(
    `SELECT count(*) AS n, sum(times) AS rows FROM (${groups})`,
    [],
    a.toolCallId,
  );
  const shown = cols.slice(0, 8);
  const rows = await store.ask(
    `SELECT * FROM (${groups}) ORDER BY times DESC, first_row LIMIT ${limit}`,
  );
  const n = Number(all.n);
  return {
    title: `Duplicates in ${set.name}`,
    columns: [
      ...shown.map((name) => ({ name })),
      { name: "times", numeric: true },
      { name: "first row", numeric: true },
    ],
    rows: rows.map((r) => [...shown.map((c) => r[c]), r.times, r.first_row]),
    facts: [
      n === 0
        ? `No two rows are the same in ${a.columns?.length ? cols.join(", ") : "all columns"}`
        : `${n} values occur more than once, in ${all.rows} rows; ${Number(all.rows) - n} rows are more than one of each`,
    ],
    how: `Rows that are equal in ${a.columns?.length ? cols.join(", ") : "every column"}, exactly as written; two missing values count as equal. For duplicates that are spelled differently compare lower(trim(…)) in data_query.`,
    notes: [],
    left: Math.max(0, n - rows.length),
  };
};

const correlation: Op = async (store, set, a) => {
  const cols = numericOf(set, a.columns, 20);
  if (cols.length < 2)
    throw new DataError("At least two numeric columns are needed.");
  const spearman = /^s/i.test(a.method ?? "");
  const where = condition(a.where);
  const found: Cell[][] = [];
  const notes: string[] = [];
  for (let i = 0; i < cols.length; i++)
    for (let j = i + 1; j < cols.length; j++) {
      const [x, y] = [cols[i].name, cols[j].name];
      const pairs = `SELECT x, y FROM (SELECT ${num(x)} AS x, ${num(y)} AS y FROM ${q(set.name)} WHERE ${where}) WHERE x IS NOT NULL AND y IS NOT NULL`;
      const rank = (c: string) =>
        `rank() OVER (ORDER BY ${c}) + (count(*) OVER (PARTITION BY ${c}) - 1) / 2.0`;
      const [r] = await store.ask(
        `WITH _p AS (${spearman ? `SELECT ${rank("x")} AS x, ${rank("y")} AS y FROM (${pairs})` : pairs}),
         _m AS (SELECT avg(x) AS mx, avg(y) AS my, count(*) AS n FROM _p)
         SELECT max(n) AS n, sum((x - mx) * (y - my)) AS xy, sum((x - mx) * (x - mx)) AS xx, sum((y - my) * (y - my)) AS yy FROM _p, _m`,
        [],
        a.toolCallId,
      );
      const n = Number(r.n ?? 0);
      if (n < 3 || !(r.xx > 0) || !(r.yy > 0)) {
        notes.push(
          `${x} and ${y}: ${n < 3 ? `only ${n} rows have both` : "one of them is always the same"}.`,
        );
        continue;
      }
      found.push([x, y, round(r.xy / Math.sqrt(r.xx * r.yy)), n]);
    }
  found.sort((p, s) => Math.abs(Number(s[2])) - Math.abs(Number(p[2])));
  const few = found.filter((f) => Number(f[3]) < 30).length;
  if (few > 0)
    notes.push(
      `${few} pairs have fewer than 30 rows: that is little to conclude from.`,
    );
  const limit = a.limit ?? 15;
  return {
    title: `Correlations in ${set.name}`,
    columns: [
      { name: "column" },
      { name: "with" },
      { name: "r", numeric: true },
      { name: "n", numeric: true },
    ],
    rows: found.slice(0, limit),
    how: `${spearman ? "Spearman: Pearson's r of the ranks, equal values share their mean rank; for relations that only go up or down together" : 'Pearson\'s r: only how well a straight line fits; one extreme value can make or hide it (compare method="spearman")'}. Over the n rows where both are numbers, strongest first. It does not say that one causes the other.`,
    notes,
    left: Math.max(0, found.length - limit),
  };
};

const outliers: Op = async (store, set, a) => {
  const cols = numericOf(set, a.columns, 20);
  const z = /^z/i.test(a.method ?? "");
  const where = condition(a.where);
  const rows: Cell[][] = [];
  const notes: string[] = [];
  const facts: string[] = [];
  const limit = a.limit ?? 5;
  for (const c of cols) {
    const [s] = await store.ask(
      summarySql(set.name, c.name, undefined, where),
      [],
      a.toolCallId,
    );
    if (!s || s.n < 5) {
      notes.push(
        `${c.name}: too few numbers (${s?.n ?? 0}) to say what is unusual.`,
      );
      continue;
    }
    const spread = z ? s.sd * 3 : (s.q3 - s.q1) * 1.5;
    const [low, high] = z
      ? [s.mean - spread, s.mean + spread]
      : [s.q1 - spread, s.q3 + spread];
    if (!(spread > 0)) {
      notes.push(
        `${c.name}: ${z ? "all values are the same" : "the middle half of the values is the same"}, so there is no measure for what is unusual.`,
      );
      continue;
    }
    const out = `${num(c.name)} < ? OR ${num(c.name)} > ?`;
    const [n] = await store.ask(
      `SELECT count(*) AS n FROM ${q(set.name)} WHERE ${where} AND (${out})`,
      [low, high],
    );
    const far = await store.ask(
      `SELECT rowid AS r, ${q(c.name)} AS x FROM ${q(set.name)} WHERE ${where} AND (${out}) ORDER BY abs(${q(c.name)} - ?) DESC LIMIT ${limit}`,
      [low, high, s.q2],
    );
    facts.push(
      `${c.name}: ${n.n} of ${s.n} outside ${round(low)} to ${round(high)}${n.n > 0 ? ` (${round((100 * n.n) / s.n)}%)` : ""}`,
    );
    for (const f of far) rows.push([c.name, f.r, round(f.x), round(s.q2)]);
  }
  return {
    title: `Outliers in ${set.name}`,
    columns: [
      { name: "column" },
      { name: "row", numeric: true },
      { name: "value", numeric: true },
      { name: "median", numeric: true },
    ],
    rows,
    facts,
    how: `${z ? "Outside of the mean ± 3 standard deviations (extreme values widen that themselves)" : "Outside of the quartiles by more than 1.5 times the distance between them (Tukey)"}. The furthest from the median first; row is the rowid in the dataset. Unusual is not wrong: look at the rows.`,
    notes,
  };
};

const UNITS: Record<string, (d: string) => string> = {
  day: (d) => `date(${d})`,
  week: (d) => `date(${d}, '-6 days', 'weekday 1')`,
  month: (d) => `strftime('%Y-%m', ${d})`,
  quarter: (d) =>
    `strftime('%Y', ${d}) || '-Q' || ((CAST(strftime('%m', ${d}) AS INTEGER) + 2) / 3)`,
  year: (d) => `strftime('%Y', ${d})`,
};
const METRICS = ["sum", "avg", "count", "min", "max"];

/** The date of a column as SQLite wants it, from the way it is written. */
async function dateSql(
  store: DatasetStore,
  set: Dataset,
  c: DataColumn,
): Promise<{ sql: string; note?: string }> {
  if (c.type === "date" || c.type === "datetime")
    return { sql: `substr(${q(c.name)}, 1, 19)` };
  const v = q(c.name);
  const parts = (order: "dmy" | "mdy") => {
    const [d, m] = order === "dmy" ? [1, 4] : [4, 1];
    return `substr(${v}, 7, 4) || '-' || substr(${v}, ${m}, 2) || '-' || substr(${v}, ${d}, 2)`;
  };
  const [r] = await store.ask(
    `SELECT count(${v}) AS n, sum(${v} GLOB '[0-3][0-9][./-][0-3][0-9][./-][0-9][0-9][0-9][0-9]*') AS ok,
       sum(${v} GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]') AS months,
       max(CAST(substr(${v}, 1, 2) AS INTEGER)) AS a, max(CAST(substr(${v}, 4, 2) AS INTEGER)) AS b FROM ${q(set.name)}`,
  );
  if (r.n > 0 && r.months >= r.n * 0.8) return { sql: `(${v} || '-01')` };
  if (r.n > 0 && r.ok >= r.n * 0.8) {
    if (r.a > 12 && r.b <= 12)
      return { sql: parts("dmy"), note: `${c.name} is written day first.` };
    if (r.b > 12 && r.a <= 12)
      return { sql: parts("mdy"), note: `${c.name} is written month first.` };
    throw new DataError(
      `${c.name} is written like 01/02/2026, and it cannot be told whether the day or the month comes first. Ask the user, then make a column with substr() in data_query.`,
    );
  }
  throw new DataError(
    `${c.name} has no dates that can be read (YYYY-MM-DD, DD.MM.YYYY, MM/DD/YYYY). It is ${c.type}.`,
  );
}

const timeseries: Op = async (store, set, a) => {
  const dates = set.columns.filter(
    (c) => c.type === "date" || c.type === "datetime",
  );
  const c = a.date
    ? columnOf(set, a.date)
    : dates.length === 1
      ? dates[0]
      : undefined;
  if (!c)
    throw new DataError(
      `date is missing: which column has the dates?${dates.length > 0 ? ` There are ${dates.map((d) => d.name).join(", ")}.` : ""}`,
    );
  const unit = a.unit ?? "month";
  if (!UNITS[unit])
    throw new DataError(`unit is one of ${Object.keys(UNITS).join(", ")}.`);
  const value = a.value ? numericOf(set, [a.value], 1)[0] : undefined;
  const metric = a.metric ?? (value ? "sum" : "count");
  if (!METRICS.includes(metric))
    throw new DataError(`metric is one of ${METRICS.join(", ")}.`);
  if (!value && metric !== "count")
    throw new DataError(`value is missing: the ${metric} of which column?`);
  const by = a.by ? columnOf(set, a.by).name : undefined;
  const where = condition(a.where);
  const d = await dateSql(store, set, c);
  const notes = d.note ? [d.note] : [];
  const limit = Math.min(a.limit ?? 60, 400);
  const rows = await store.ask(
    `SELECT p, ${by ? "g," : ""} ${value ? `${metric}(x)` : "count(*)"} AS v, count(*) AS n, count(*) OVER () AS periods
     FROM (SELECT ${UNITS[unit](d.sql)} AS p, ${by ? `${q(by)} AS g,` : ""} ${value ? num(value.name) : "1"} AS x FROM ${q(set.name)} WHERE ${where})
     WHERE p IS NOT NULL GROUP BY p${by ? ", g" : ""} ORDER BY p${by ? ", g" : ""} LIMIT ${limit}`,
    [],
    a.toolCallId,
  );
  const [range] = await store.ask(
    `SELECT min(date(${d.sql})) AS a, max(date(${d.sql})) AS b, sum(date(${d.sql}) IS NULL) AS none FROM ${q(set.name)} WHERE ${where}`,
  );
  if (Number(range.none) > 0)
    notes.push(
      `${range.none} rows have no date that can be read and were left out.`,
    );
  const have = [...new Set(rows.map((r) => String(r.p)))];
  const gaps = missingPeriods(have, unit);
  if (gaps.length > 0)
    notes.push(
      `Without any rows, and not shown as 0: ${gaps.slice(0, 12).join(", ")}${gaps.length > 12 ? ` and ${gaps.length - 12} more` : ""}.`,
    );
  notes.push(
    `The dates go from ${range.a} to ${range.b}: the first and the last ${unit} may not be complete.`,
  );
  return {
    title: `${value ? `${metric} of ${value.name}` : "Rows"} per ${unit}${by ? ` and ${by}` : ""}`,
    columns: [
      { name: unit },
      ...(by ? [{ name: by }] : []),
      { name: value ? `${metric} ${value.name}` : "count", numeric: true },
      { name: "rows", numeric: true },
    ],
    rows: rows.map((r) => [r.p, ...(by ? [r.g] : []), round(r.v), r.n]),
    how: `Grouped by the ${unit} of ${c.name}${unit === "week" ? " (its Monday)" : ""}.`,
    notes,
    left: Math.max(0, Number(rows[0]?.periods ?? 0) - rows.length),
  };
};

/** Periods between the first and the last that do not occur. */
export function missingPeriods(have: string[], unit: string): string[] {
  if (have.length < 2) return [];
  const there = new Set(have);
  const out: string[] = [];
  const next = (p: string): string => {
    if (unit === "year") return String(Number(p) + 1);
    if (unit === "month") {
      const [y, m] = p.split("-").map(Number);
      return m === 12
        ? `${y + 1}-01`
        : `${y}-${String(m + 1).padStart(2, "0")}`;
    }
    if (unit === "quarter") {
      const [y, k] = p.split("-Q").map(Number);
      return k === 4 ? `${y + 1}-Q1` : `${y}-Q${k + 1}`;
    }
    const t = new Date(`${p}T00:00:00Z`);
    t.setUTCDate(t.getUTCDate() + (unit === "week" ? 7 : 1));
    return t.toISOString().slice(0, 10);
  };
  const last = have.at(-1)!;
  for (let p = next(have[0]), n = 0; p < last && n < 5000; p = next(p), n++)
    if (!there.has(p)) out.push(p);
  return out;
}

export const OPERATIONS: Record<string, Op> = {
  summary,
  frequency,
  missing,
  duplicates,
  correlation,
  outliers,
  timeseries,
};

export async function analyze(set: Dataset, a: AnalyzeArgs): Promise<Analysis> {
  const op = OPERATIONS[a.operation];
  if (!op)
    throw new DataError(
      `operation is one of ${Object.keys(OPERATIONS).join(", ")}.`,
    );
  if (set.rows === 0) throw new DataError(`${set.name} has no rows.`);
  const r = await op(DatasetStore.getInstance(), set, {
    ...a,
    limit:
      a.limit === undefined
        ? undefined
        : Math.min(400, Math.max(1, Math.trunc(a.limit))),
  });
  if (set.partial) r.notes.push(`${set.name} is not complete: ${set.partial}.`);
  if (a.where) r.notes.push(`Only rows where ${a.where}.`);
  return r;
}

/** More are named, not looked into: each one is a pass over all rows. */
export const MAX_PROFILED = 60;

export interface ColumnProfile {
  column: DataColumn;
  different: number;
  examples: Cell[];
  low?: Cell;
  high?: Cell;
  mean?: Cell;
  median?: Cell;
  sd?: Cell;
  top?: { value: Cell; n: number };
  /** Values that are not of the type. */
  odd?: Cell[];
}

export async function profile(
  set: Dataset,
  names?: string[],
  toolCallId?: string,
): Promise<ColumnProfile[]> {
  const store = DatasetStore.getInstance();
  const cols = (
    names?.length ? names.map((n) => columnOf(set, n)) : set.columns
  ).slice(0, MAX_PROFILED);
  const out: ColumnProfile[] = [];
  for (const column of cols) {
    const c = q(column.name);
    const t = q(set.name);
    const [r] = await store.ask(
      `SELECT count(DISTINCT ${c}) AS d, min(${c}) AS low, max(${c}) AS high FROM ${t}`,
      [],
      toolCallId,
    );
    const top = await store.ask(
      `SELECT ${c} AS value, count(*) AS n FROM ${t} WHERE ${c} IS NOT NULL GROUP BY ${c} ORDER BY n DESC, ${c} LIMIT 1`,
    );
    // from all over the rows, not the first ones
    const some = await store.ask(
      `SELECT DISTINCT ${c} AS v FROM ${t} WHERE ${c} IS NOT NULL AND rowid % max(1, ${Math.floor(set.rows / 40)}) = 0 LIMIT 3`,
    );
    const p: ColumnProfile = {
      column,
      different: Number(r.d),
      examples: some.map((x) => x.v),
      ...(top[0]?.n > 1 && { top: top[0] }),
    };
    if (isNumeric(column)) {
      const [s] = await store.ask(
        summarySql(set.name, column.name, undefined, "1"),
      );
      if (s)
        Object.assign(p, {
          low: round(s.low),
          high: round(s.high),
          mean: round(s.mean),
          median: round(s.q2),
          sd: round(s.sd),
        });
      if (column.other > 0)
        p.odd = (
          await store.ask(
            `SELECT DISTINCT ${c} AS v FROM ${t} WHERE typeof(${c}) = 'text' LIMIT 3`,
          )
        ).map((x) => x.v);
    } else if (column.type === "date" || column.type === "datetime") {
      Object.assign(p, { low: r.low, high: r.high });
      if (column.other > 0)
        p.odd = (
          await store.ask(
            `SELECT DISTINCT ${c} AS v FROM ${t} WHERE ${c} IS NOT NULL AND NOT ${c} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*' LIMIT 3`,
          )
        ).map((x) => x.v);
    }
    out.push(p);
  }
  return out;
}
