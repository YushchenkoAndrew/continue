import type { DataView } from "./types";

/**
 * Whether a panel can be drawn: it comes out of a saved chat, which may be from another version, cut
 * off or edited. Shared by core and chat, so it needs nothing else.
 */
const LIMIT = 20_000;
const isText = (x: unknown): x is string => typeof x === "string";
const isObject = (x: unknown): x is Record<string, any> =>
  !!x && typeof x === "object" && !Array.isArray(x);
const isNumber = (x: unknown) => typeof x === "number" && Number.isFinite(x);
const isCell = (x: unknown) =>
  x === null || ["string", "number", "boolean"].includes(typeof x);

export function brokenView(v: unknown): string | undefined {
  if (!isObject(v)) return "nothing is there";
  if (!isText(v.title) || !isText(v.from)) return "it has no title";
  if (
    v.notes !== undefined &&
    !(Array.isArray(v.notes) && v.notes.every(isText))
  )
    return "its notes cannot be read";
  switch (v.kind as DataView["kind"]) {
    case "table":
      if (!Array.isArray(v.columns) || !Array.isArray(v.rows))
        return "it has no columns or rows";
      if (!v.columns.every((c: any) => isObject(c) && isText(c.name)))
        return "its columns have no names";
      return v.rows.every(
        (r: any) =>
          Array.isArray(r) && r.length === v.columns.length && r.every(isCell),
      )
        ? undefined
        : "its rows do not fit its columns";
    case "chart":
      return brokenChart(v);
    case "report":
      if (!isText(v.markdown) || !Array.isArray(v.charts))
        return "it has no text";
      return v.charts.map(brokenView).find(Boolean);
    case "sources":
      return Array.isArray(v.sources) &&
        Array.isArray(v.queries) &&
        v.sources.every(
          (s: any) => isObject(s) && isText(s.id) && isText(s.url),
        )
        ? undefined
        : "its sources cannot be read";
    default:
      return `"${String(v.kind).slice(0, 20)}" is nothing this version can show`;
  }
}

function brokenChart(v: Record<string, any>): string | undefined {
  const types = ["bar", "line", "area", "scatter", "histogram", "pie"];
  if (!types.includes(v.type))
    return `"${String(v.type).slice(0, 20)}" is no type of chart`;
  if (!Array.isArray(v.series) || v.series.length === 0)
    return "it has no values";
  if (!v.series.every((s: any) => isObject(s) && isText(s.name)))
    return "its series have no names";
  if (!isText(v.x) || !isText(v.y)) return "its axes have no names";
  if (v.type === "scatter")
    return v.series.every(
      (s: any) =>
        Array.isArray(s.points) &&
        s.points.length <= LIMIT &&
        s.points.every(
          (p: any) => Array.isArray(p) && p.length === 2 && p.every(isNumber),
        ),
    ) && v.series.some((s: any) => s.points.length > 0)
      ? undefined
      : "its points are no numbers";
  if (
    !Array.isArray(v.labels) ||
    v.labels.length === 0 ||
    v.labels.length > LIMIT ||
    !v.labels.every(isText)
  )
    return "it has no labels";
  if (
    !v.series.every(
      (s: any) =>
        Array.isArray(s.values) &&
        s.values.length === v.labels.length &&
        s.values.every((x: any) => x === null || isNumber(x)),
    )
  )
    return "its values are no numbers, or do not fit its labels";
  const all = v.series.flatMap((s: any) => s.values as (number | null)[]);
  if (!all.some((x: number | null) => x !== null))
    return "all values are missing";
  if (v.type === "pie")
    return all.every((x: number | null) => x !== null && x > 0)
      ? undefined
      : "a pie needs values above zero";
  return undefined;
}
