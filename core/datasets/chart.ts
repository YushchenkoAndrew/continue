/**
 * Charts from what a query returns. No value is made up: a missing one is a gap, a name that occurs
 * twice needs an aggregate, and what does not fit on the chart is said.
 */
import { quoted as q } from "../database/sql";
import type { Cell } from "../database/types";
import { round } from "./analyze";
import { badFormat, formatValue } from "./format";
import { DatasetStore } from "./store";
import { ChartType, ChartView, DataError } from "./types";

export interface ChartArgs {
  type: string;
  /** SQL over datasets, or the name of one. */
  sql?: string;
  source?: string;
  x: string;
  y?: string | string[];
  group?: string;
  aggregate?: string;
  bins?: number;
  title?: string;
  note?: string;
  /** Column → the name that is shown for it. */
  labels?: Record<string, string>;
  /** What the values are counted in. */
  unit?: string;
  format?: string;
  x_format?: string;
  stacked?: boolean;
  /** What is shown as the source, where the name of the dataset says nothing. */
  from?: string;
  toolCallId?: string;
}

export const TYPES: ChartType[] = [
  "bar",
  "line",
  "area",
  "scatter",
  "histogram",
  "pie",
];
const AGGREGATES = ["sum", "avg", "count", "min", "max"];
const MOST = {
  bar: 40,
  /** Places along the axis, for one series; several share twice as many. */
  line: 1500,
  scatter: 2000,
  pie: 8,
  series: 8,
  clouds: 3,
};
const KEPT = 60;

const charts = new Map<string, ChartView>();
let last = 0;
export const chartOf = (id: string) => charts.get(id);

const text = (v: Cell) => (v === null ? "(missing)" : String(v));
const DIGITS = /^-?\d*\.?\d+$/;
/**
 * Numbers, and texts that are nothing but one: a column where some words are among the numbers is kept
 * as text, and its numbers are not missing for that. The same in SQL.
 */
const number = (v: Cell) => {
  const n = typeof v === "string" && DIGITS.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n)
    ? (round(n) as number)
    : null;
};
const numberIn = (c: string) =>
  `CASE WHEN typeof(${c}) IN ('integer','real') THEN ${c} WHEN typeof(${c}) = 'text' AND ${c} GLOB '*[0-9]' AND ${c} NOT GLOB '*[^0-9.-]*' AND ${c} NOT GLOB '?*-*' AND ${c} NOT GLOB '*.*.*' THEN CAST(${c} AS REAL) END`;

export async function makeChart(a: ChartArgs): Promise<ChartView> {
  const type = a.type as ChartType;
  if (!TYPES.includes(type))
    throw new DataError(`type is one of ${TYPES.join(", ")}.`);
  for (const f of [a.format, a.x_format]) {
    const bad = f !== undefined && f !== null && badFormat(f);
    if (bad) throw new DataError(bad);
  }
  if (a.stacked && type !== "bar" && type !== "area")
    throw new DataError("stacked is for bar and area charts.");
  if (a.aggregate && !AGGREGATES.includes(a.aggregate))
    throw new DataError(`aggregate is one of ${AGGREGATES.join(", ")}.`);
  const store = DatasetStore.getInstance();
  const table = a.sql
    ? `(\n${a.sql.replace(/;\s*$/, "")}\n)`
    : a.source && q(a.source);
  if (!table) throw new DataError("source or sql is missing.");
  const select = (sql: string, limit: number) =>
    store.select(sql, undefined, { limit, toolCallId: a.toolCallId });

  const { columns, from } = await select(`SELECT * FROM ${table}`, 1);
  const named = (n: string) => {
    const c = columns.find((k) => k.name.toLowerCase() === n.toLowerCase());
    if (c) return c.name;
    throw new DataError(
      `There is no column "${n}". There are: ${columns.map((k) => k.name).join(", ")}.`,
    );
  };
  if (!a.x) throw new DataError("x is missing: the column along the axis.");
  const x = named(a.x);
  const ys = (a.y === undefined ? [] : [a.y].flat()).map(named);
  const group = a.group ? named(a.group) : undefined;
  const notes: string[] = [];
  // a chart of half of the rows looks like one of all of them
  for (const n of new Set([...(a.source ? [a.source] : []), ...from])) {
    const partial = store.get(n)?.partial;
    if (partial) notes.push(`Not all of the data: ${partial}.`);
  }
  const shown = new Map(
    Object.entries(a.labels ?? {}).map(([k, v]) => [
      named(k),
      String(v).trim() || k,
    ]),
  );
  if (new Set(shown.values()).size < shown.size)
    throw new DataError("Two columns have the same name in labels.");
  const called = (n: string) => shown.get(n) ?? n;
  const keep = (
    v: Pick<ChartView, "x" | "y" | "labels" | "series"> & { title: string },
  ): ChartView => {
    if (
      v.series.every((s) =>
        (s.values ?? s.points ?? []).every((p) => p === null),
      )
    )
      throw new DataError(
        `There is nothing to draw: ${ys.join(", ") || x} has no numbers here.`,
      );
    const view: ChartView = {
      kind: "chart",
      id: `chart-${++last}`,
      type,
      ...v,
      x: called(v.x),
      // a histogram counts rows, whatever the numbers along its axis are
      y:
        (type !== "histogram" && a.unit?.trim()) ||
        (ys.length > 0 ? ys.map(called).join(", ") : v.y),
      // with group the names are values, not columns
      series: group
        ? v.series
        : v.series.map((s) => ({ ...s, name: called(s.name) })),
      title: a.title?.trim() || v.title,
      from: a.from ?? a.source ?? "a query over datasets",
      ...(a.note?.trim() && { note: a.note.trim().slice(0, 300) }),
      ...(a.format && type !== "histogram" && { format: a.format }),
      ...(a.x_format && { xFormat: a.x_format }),
      ...(a.stacked && v.series.length > 1 && { stacked: true }),
      ...(notes.length > 0 && { notes }),
    };
    charts.set(view.id, view);
    for (const id of charts.keys()) {
      if (charts.size <= KEPT) break;
      charts.delete(id);
    }
    return view;
  };

  if (type === "histogram") return keep(await histogram());
  if (type === "scatter") return keep(await scatter());

  if (ys.length === 0 && a.aggregate !== "count")
    throw new DataError(
      'y is missing: the column with the values, or aggregate="count" for the number of rows.',
    );
  if (group && ys.length > 1)
    throw new DataError("group works with one y column.");
  if (type === "pie" && (group || ys.length > 1))
    throw new DataError("A pie shows one column of values. Use a bar chart.");
  const num = (c: string) => numberIn(q(c));
  const values = ys.length > 0 ? ys : [undefined];
  const sql = a.aggregate
    ? `SELECT ${q(x)} AS x, ${group ? `${q(group)} AS g, ` : ""}${values
        .map((y, i) =>
          y && a.aggregate !== "count"
            ? `${a.aggregate}(${num(y)}) AS v${i}`
            : `count(${y ? q(y) : "*"}) AS v${i}`,
        )
        .join(", ")} FROM ${table} GROUP BY 1${group ? ", 2" : ""}`
    : `SELECT ${q(x)} AS x, ${group ? `${q(group)} AS g, ` : ""}${ys.map((y, i) => `${q(y)} AS v${i}`).join(", ")} FROM ${table}`;
  const LIMIT = 200_000;
  const got = await select(sql, LIMIT);
  if (got.total > LIMIT)
    throw new DataError(
      `${got.total.toLocaleString("en")} points are too many. Group them first, or add aggregate.`,
    );
  const first = group ? 2 : 1;
  const labels = new Map<string, { raw: Cell; cells: Map<string, Cell> }>();
  const names = new Set<string>();
  for (const r of got.rows) {
    const label = text(r[0]);
    const at = labels.get(label) ?? { raw: r[0], cells: new Map() };
    labels.set(label, at);
    r.slice(first).forEach((v, i) => {
      const series = group ? text(r[1]) : (ys[i] ?? "count");
      names.add(series);
      if (at.cells.has(series))
        throw new DataError(
          `${x} "${label}" occurs more than once${group ? ` for ${series}` : ""}. Say how the values are put together: aggregate="sum", "avg", "count", "min" or "max".`,
        );
      at.cells.set(series, v);
    });
  }
  let rows = [...labels];
  const ordered = rows.every(
    ([l, r]) => typeof r.raw === "number" || /^\d{4}(-|$)/.test(l),
  );
  const total = (r: (typeof rows)[number]) =>
    [...r[1].cells.values()].reduce<number>((n, v) => n + (number(v) ?? 0), 0);
  // the order of a query is kept, unless it was put together here
  const along = type === "line" || type === "area";
  if (along || ordered || !a.sql || a.aggregate) {
    if (ordered)
      rows.sort(([k, p], [l, s]) =>
        typeof p.raw === "number" && typeof s.raw === "number"
          ? p.raw - s.raw
          : k < l
            ? -1
            : 1,
      );
    else if (!along) rows.sort((p, s) => total(s) - total(p));
  }
  let series = [...names];
  if (series.length > MOST.series) {
    const sums = new Map(
      series.map((s) => [
        s,
        rows.reduce(
          (n, r) => n + Math.abs(number(r[1].cells.get(s) ?? null) ?? 0),
          0,
        ),
      ]),
    );
    series = series
      .sort((p, s) => sums.get(s)! - sums.get(p)!)
      .slice(0, MOST.series);
    notes.push(
      `${names.size - MOST.series} smaller groups of ${group} are not shown.`,
    );
  }
  const title = `${ys.length > 0 ? `${a.aggregate ? `${a.aggregate} of ` : ""}${ys.map(called).join(", ")}` : "Rows"} by ${called(x)}${group ? ` and ${called(group)}` : ""}`;
  const y = ys.length > 0 ? ys.join(", ") : "rows";

  if (type === "pie") {
    const parts = rows.map(
      (r) => [r[0], number([...r[1].cells.values()][0])] as const,
    );
    if (parts.some(([, v]) => v !== null && v < 0))
      throw new DataError(
        "A pie cannot show values below zero. Use a bar chart.",
      );
    const real = parts.filter((p): p is [string, number] => (p[1] ?? 0) > 0);
    if (real.length < parts.length)
      notes.push(`${parts.length - real.length} parts are zero or missing.`);
    real.sort((p, s) => s[1] - p[1]);
    if (real.length > MOST.pie) {
      const rest = real.splice(MOST.pie - 1);
      real.push([
        `${rest.length} others`,
        round(rest.reduce((n, r) => n + r[1], 0)) as number,
      ]);
      notes.push(`The ${rest.length} smallest parts are put together.`);
    }
    return keep({
      title,
      x,
      y,
      labels: real.map((r) => r[0]),
      series: [{ name: y, values: real.map((r) => r[1]) }],
    });
  }
  const most = along
    ? Math.min(MOST.line, Math.floor((2 * MOST.line) / series.length))
    : MOST.bar;
  if (rows.length > most && along) {
    if (!ordered)
      throw new DataError(
        `${rows.length} names are too many along the axis. Group them, or use a bar chart of the largest.`,
      );
    const all = rows.length;
    rows = extremes(rows, series, most);
    notes.push(
      `Drawn from ${rows.length.toLocaleString("en")} of ${all.toLocaleString("en")} points: the lowest and the highest of each stretch.`,
    );
  } else if (rows.length > most) {
    notes.push(
      `${rows.length - most} of ${rows.length} bars are not shown: ${ordered ? "only the last ones are here" : "only the largest are here"}.`,
    );
    rows = ordered ? rows.slice(-most) : rows.slice(0, most);
  }
  const drawn = series.map((name) => ({
    name,
    values: rows.map((r) => number(r[1].cells.get(name) ?? null)),
  }));
  const holes = drawn.reduce(
    (n, s) => n + s.values.filter((v) => v === null).length,
    0,
  );
  if (a.stacked && drawn.some((s) => s.values.some((v) => (v ?? 0) < 0)))
    throw new DataError(
      "Values below zero cannot be stacked. Leave out stacked.",
    );
  if (holes > 0)
    notes.push(
      a.stacked
        ? `${holes} values are missing: they add nothing to the height, which is not the same as 0.`
        : `${holes} values are missing and left empty, not drawn as 0.`,
    );
  return keep({ title, x, y, labels: rows.map((r) => r[0]), series: drawn });

  async function histogram() {
    const c = numberIn(q(x));
    const [[n, low, high, all, whole]] = (
      await select(
        `SELECT count(${c}), min(${c}), max(${c}), count(*), sum(typeof(${c}) = 'real') FROM ${table}`,
        1,
      )
    ).rows as [number, number, number, number, number][];
    if (!n) throw new DataError(`${x} has no numbers.`);
    if (all > n)
      notes.push(
        `${all - n} values are missing or no numbers and were left out.`,
      );
    let bins = Math.trunc(a.bins ?? 0) || Math.ceil(Math.log2(n) + 1);
    bins = Math.min(60, Math.max(1, low === high ? 1 : bins));
    // whole numbers are not divided into parts of one
    let width = (high - low) / bins || 1;
    if (!whole) {
      width = Math.max(1, Math.ceil((high - low + 1) / bins));
      bins = Math.max(1, Math.ceil((high - low + 1) / width));
    }
    const counts = new Map(
      (
        await select(
          `SELECT min(CAST((x - (${low})) / ${width.toPrecision(15)} AS INTEGER), ${bins - 1}) AS b, count(*) FROM (SELECT ${c} AS x FROM ${table}) WHERE x IS NOT NULL GROUP BY 1`,
          100,
        )
      ).rows.map((r) => [Number(r[0]), Number(r[1])]),
    );
    const edge = (i: number) => round(low + i * width) as number;
    const written = (n: number) =>
      a.format ? formatValue(n, a.format) : String(n);
    return {
      title: `Distribution of ${called(x)}`,
      x,
      y: "rows",
      labels: Array.from({ length: bins }, (_, i) =>
        !whole && width === 1
          ? written(edge(i))
          : `${written(edge(i))} to ${written(whole ? edge(i + 1) : edge(i + 1) - 1)}`,
      ),
      // nothing falls into a bin: that is a zero that was counted
      series: [
        {
          name: "rows",
          values: Array.from({ length: bins }, (_, i) => counts.get(i) ?? 0),
        },
      ],
    };
  }

  async function scatter() {
    if (ys.length !== 1)
      throw new DataError("A scatter chart needs one y column.");
    const [nx, ny] = [numberIn(q(x)), numberIn(q(ys[0]))];
    const both = `(${nx}) IS NOT NULL AND (${ny}) IS NOT NULL`;
    const [[all, good]] = (
      await select(`SELECT count(*), sum(${both}) FROM ${table}`, 1)
    ).rows as [number, number][];
    if (!good)
      throw new DataError(`No row has numbers in both ${x} and ${ys[0]}.`);
    if (good < all)
      notes.push(
        `${all - good} rows without a number in ${x} or ${ys[0]} were left out.`,
      );
    const every = Math.ceil(good / MOST.scatter);
    if (every > 1)
      notes.push(
        `Every ${every}th of ${good.toLocaleString("en")} points is drawn.`,
      );
    const { rows } = await select(
      `SELECT x, y, g FROM (SELECT ${nx} AS x, ${ny} AS y, ${group ? q(group) : "NULL"} AS g, row_number() OVER () AS n FROM ${table} WHERE ${both}) WHERE (n - 1) % ${every} = 0`,
      MOST.scatter,
    );
    const by = new Map<string, [number, number][]>();
    for (const r of rows) {
      const g = group ? text(r[2]) : ys[0];
      by.set(g, [...(by.get(g) ?? []), [r[0] as number, r[1] as number]]);
    }
    if (by.size > MOST.clouds)
      throw new DataError(
        `${group} has ${by.size} values; more than ${MOST.clouds} cannot be told apart in a scatter chart. Filter with sql, or leave out group.`,
      );
    return {
      title: `${called(ys[0])} against ${called(x)}`,
      x,
      y: ys[0],
      series: [...by].map(([name, points]) => ({ name, points })),
    };
  }
}

type Row = [string, { raw: Cell; cells: Map<string, Cell> }];
/**
 * Fewer points with the same shape: of each stretch those where a series is lowest and highest, so no
 * peak is lost. They are points that are there, not averages.
 */
function extremes(rows: Row[], series: string[], most: number): Row[] {
  const stretches = Math.max(1, Math.floor((most - 2) / (2 * series.length)));
  const keep = new Set([0, rows.length - 1]);
  for (let i = 0; i < stretches; i++) {
    const from = Math.floor((i * rows.length) / stretches);
    const to = Math.floor(((i + 1) * rows.length) / stretches);
    for (const s of series) {
      let [low, high] = [-1, -1];
      let [min, max] = [Infinity, -Infinity];
      let hole = -1;
      for (let k = from; k < to; k++) {
        const v = number(rows[k][1].cells.get(s) ?? null);
        if (v === null) hole = k;
        else {
          if (v < min) [min, low] = [v, k];
          if (v > max) [max, high] = [v, k];
        }
      }
      // a stretch without any value stays a gap
      for (const k of low < 0 ? [hole] : [low, high]) if (k >= 0) keep.add(k);
    }
  }
  return [...keep].sort((p, s) => p - s).map((k) => rows[k]);
}

/** The values of a chart as a table in Markdown. */
export function chartTable(c: ChartView, most = 40): string {
  if (!c.labels)
    return `${c.series.reduce((n, s) => n + (s.points?.length ?? 0), 0)} points of ${c.y} against ${c.x}`;
  const cell = (v: unknown) => String(v ?? "–").replace(/\|/g, "\\|");
  return [
    `| ${[c.x, ...c.series.map((s) => s.name)].map(cell).join(" | ")} |`,
    `|${" --- |".repeat(c.series.length + 1)}`,
    ...c.labels
      .slice(0, most)
      .map(
        (l, i) =>
          `| ${[l, ...c.series.map((s) => s.values?.[i])].map(cell).join(" | ")} |`,
      ),
    ...(c.labels.length > most
      ? [`\n${c.labels.length - most} more are left out.`]
      : []),
  ].join("\n");
}
