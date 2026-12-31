import type { ChatHistoryItem } from "core";
import { BuiltInToolNames as T } from "core/tools/builtIn";
import {
  renderChatMessage,
  renderContextItems,
} from "core/util/messageContent";

/** 1,234.5 · 1234.5 · -3 · 1.2e6 · 12% */
const NUMBER = /-?\d+(?:,\d{3})+(?:\.\d+)?|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi;
/** A cell that is a number with at most a sign and a unit: "≈ 1,200 ms", "12%". Words with numbers in them are words. */
const VALUE =
  /^[~≈<>≤≥=+$€£¥₴\s]*(-?\d[\d,]*(?:\.\d+)?)\s*(?:%|[^\s\d]{1,12})?$/u;
const NAMED = 5;
const DRAWN = new Set<string>([T.DataChart, T.DataTable]);

const parse = (s: string) => Number(s.replace(/,/g, ""));
const decimals = (n: number) => {
  const s = String(n);
  return /e/i.test(s) ? 0 : (s.split(".")[1]?.length ?? 0);
};

/** All numbers that the user has written or attached and that tools have returned. */
function numbersIn(history: ChatHistoryItem[]): number[] {
  const texts = history.flatMap((h) => [
    ...(h.message.role === "user"
      ? [renderChatMessage(h.message), renderContextItems(h.contextItems ?? [])]
      : []),
    ...(h.toolCallStates ?? [])
      // what was refused here repeats the values of the call
      .filter(
        (c) => c.status === "done" || !DRAWN.has(c.toolCall.function.name),
      )
      .flatMap((c) => (c.output ?? []).map((i) => i.content)),
  ]);
  const out = new Set<number>();
  for (const t of texts)
    for (const m of t.match(NUMBER) ?? []) {
      out.add(parse(m));
      // "1,200" is one number or two, and "2026-01" is no minus one
      for (const part of m.split(",")) out.add(Math.abs(Number(part)));
    }
  return [...out].filter(Number.isFinite);
}

/**
 * A chart or a table from values that came with the call shows only what is known: each number has to
 * be in the conversation, as it is, rounded, or as the percentage of a share. What has to be worked out
 * is worked out by a query. Otherwise a plausible picture of nothing would look like a result.
 */
export function unknownValues(
  history: ChatHistoryItem[],
  tool: string,
  args: any,
): string | undefined {
  if (!DRAWN.has(tool)) return undefined;
  const rows: unknown = args?.data;
  if (!Array.isArray(rows)) return undefined;
  const given: { at: string; v: number }[] = [];
  /** 1, 2, 3 … is the number of the row, not a measurement. */
  const isCounter = (k: string) => {
    const first = Number((rows[0] as any)?.[k]);
    return (
      (first === 0 || first === 1) &&
      rows.every((r, i) => Number(r?.[k]) === first + i)
    );
  };
  rows.forEach((r, i) => {
    if (!r || typeof r !== "object") return;
    for (const [k, v] of Object.entries(r)) {
      const n =
        typeof v === "number"
          ? v
          : typeof v === "string"
            ? parse(VALUE.exec(v.trim())?.[1] ?? "no number")
            : NaN;
      if (Number.isFinite(n) && !isCounter(k))
        given.push({ at: `${k} ${JSON.stringify(v)} (row ${i + 1})`, v: n });
    }
  });
  if (given.length === 0) return undefined;
  const known = numbersIn(history);
  const rounded = new Map<number, Set<string>>();
  const has = (v: number) => {
    const d = Math.min(12, decimals(v));
    if (!rounded.has(d)) {
      const set = new Set<string>();
      for (const n of known)
        // 0.123 is 12.3%
        for (const x of [n, n * 100]) set.add(Math.abs(x).toFixed(d));
      rounded.set(d, set);
    }
    return rounded.get(d)!.has(Math.abs(v).toFixed(d));
  };
  const unknown = given.filter((g) => !has(g.v));
  if (unknown.length === 0) return undefined;
  return `Not shown: ${unknown.length === given.length ? "none" : `${unknown.length}`} of the ${given.length} numbers in data ${unknown.length === given.length ? "is" : unknown.length === 1 ? "is not" : "are not"} in anything a tool has returned or the user has written, for example ${unknown
    .slice(0, NAMED)
    .map((u) => u.at)
    .join(
      ", ",
    )}. Only real values are drawn. Get them first (db_query, data_query, a file, a page, a test run) and give source=result_N or the values as they are there. What has to be calculated: show the raw values, then use sql. A value that is not known is null.`;
}
