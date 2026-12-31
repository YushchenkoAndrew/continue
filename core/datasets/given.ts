/**
 * Rows that come with the call itself: what the user has typed, what stands in a page or a test run.
 * Whether the numbers are really from there is checked in the chat, which has the conversation
 * (gui/src/util/givenValues.ts).
 */
import type { Cell } from "../database/types";
import { DatasetStore } from "./store";
import { DataError, Dataset } from "./types";

const MAX_ROWS = 500;
const MAX_COLUMNS = 30;
const MAX_TEXT = 1000;
const NUMBER = /^\s*-?\d+(\.\d+)?\s*$/;

export async function givenSet(data: unknown, from: unknown): Promise<Dataset> {
  if (!Array.isArray(data) || data.length === 0)
    throw new DataError(
      'data is a list of rows: [{"month": "January", "revenue": 1200}, …].',
    );
  if (typeof from !== "string" || !from.trim())
    throw new DataError(
      "from is missing: say where the values of data are from, for example the user's message or a source id.",
    );
  if (data.length > MAX_ROWS)
    throw new DataError(
      `data has ${data.length} rows; at most ${MAX_ROWS} go into a call. Use source or sql.`,
    );
  const names: string[] = [];
  data.forEach((r, i) => {
    if (!r || typeof r !== "object" || Array.isArray(r))
      throw new DataError(
        `Row ${i + 1} of data is no object with a value for each column.`,
      );
    for (const [k, v] of Object.entries(r)) {
      if (!names.includes(k)) names.push(k);
      if (v !== null && typeof v === "object")
        throw new DataError(
          `Row ${i + 1}, ${k}: a value is a text, a number or null, not a list or an object.`,
        );
    }
  });
  if (names.length === 0 || names.length > MAX_COLUMNS)
    throw new DataError(
      `data has ${names.length} columns; 1 to ${MAX_COLUMNS} are possible.`,
    );
  const rows = data.map((r) =>
    names.map((n): Cell => {
      const v = (r as Record<string, unknown>)[n];
      // a value that is not there is missing, whatever it is written as
      if (v === undefined || v === null || v === "") return null;
      if (typeof v === "number") return Number.isFinite(v) ? v : null;
      if (typeof v === "boolean") return String(v);
      const s = String(v);
      return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}…` : s;
    }),
  );
  // "12.5" in quotes is a number if the whole column is like that
  names.forEach((_, c) => {
    const there = rows.map((r) => r[c]).filter((v) => v !== null);
    if (
      there.some((v) => typeof v === "string") &&
      there.every(
        (v) =>
          typeof v === "number" ||
          (NUMBER.test(String(v)) && !/^\s*-?0\d/.test(String(v))),
      )
    )
      for (const r of rows) if (r[c] !== null) r[c] = Number(r[c]);
  });
  return DatasetStore.getInstance().fromRows(
    "given",
    { kind: "given", note: from.trim().slice(0, 200) },
    names.map((name) => ({ name })),
    rows,
    undefined,
    {},
  );
}
