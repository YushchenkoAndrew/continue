import type { Cell } from "../database/types";
import { joinLines } from "../util/joinLines";
import { estimateTokens } from "../util/tokenEstimate";

const CELL = 160;
/** What a table in the chat keeps for good; the rest is asked for while the window is open. */
const VIEW_ROWS = 200;
const VIEW_TEXT = 60_000;

/** Names of columns whose values are nobody's business; a courtesy, no protection: a query can rename them. */
const PRIVATE =
  /pass(word|wd|phrase)|(^|_)pwd($|_)|secret|api_?key|private_?key|(access|auth|refresh|session|reset)_?token|(^|_)token($|_)|card_?(number|no)|(^|_)cvv|(^|_)(ssn|iban)($|_)/i;
export const isPrivate = (column: string) => PRIVATE.test(column);
const HIDDEN = "[hidden]";

/** Values of columns with passwords, keys and the like, replaced. */
export function withoutPrivate(
  columns: { name: string }[],
  rows: Cell[][],
): { rows: Cell[][]; hidden: string[] } {
  const at = columns.flatMap((c, i) => (isPrivate(c.name) ? [i] : []));
  if (at.length === 0) return { rows, hidden: [] };
  return {
    rows: rows.map((r) =>
      r.map((v, i) => (at.includes(i) && v !== null ? HIDDEN : v)),
    ),
    hidden: at.map((i) => columns[i].name),
  };
}

export function cellText(v: Cell): string {
  if (v === null) return "NULL";
  const s = joinLines(String(v), " ⏎ ").replace(/\|/g, "¦");
  return s.length > CELL ? `${s.slice(0, CELL)}… (${s.length} characters)` : s;
}

/** Rows as lines with | between the values, as many as fit. */
export function rowsText(
  columns: { name: string; type?: string }[],
  rows: Cell[][],
  maxTokens: number,
): { text: string; shown: number } {
  const lines = [
    columns.map((c) => (c.type ? `${c.name} (${c.type})` : c.name)).join(" | "),
  ];
  let used = estimateTokens(lines[0]);
  let shown = 0;
  for (const r of rows) {
    const l = r.map(cellText).join(" | ");
    used += estimateTokens(l) + 1;
    if (shown > 0 && used > maxTokens) break;
    lines.push(l);
    shown++;
  }
  return { text: lines.join("\n"), shown };
}

const NUMERIC =
  /^(numeric|decimal|bigint|money|double|real|float|integer|smallint|int\d?)/i;
/** Numbers stand at the right, those that came as text to keep every digit as well. */
export const isNumeric = (type: string | undefined, values: Cell[]) =>
  values.some((v) => typeof v === "number") ||
  (NUMERIC.test(type ?? "") && values.some((v) => v !== null));

/** The rows that are saved with the chat: a preview, not a copy of the data. */
export function viewRows(rows: Cell[][]): Cell[][] {
  const out: Cell[][] = [];
  let used = 0;
  for (const r of rows.slice(0, VIEW_ROWS)) {
    const cells = r.map((v) => (typeof v === "string" ? cellText(v) : v));
    used += cells.reduce<number>((n, v) => n + String(v).length, 0);
    if (out.length > 0 && used > VIEW_TEXT) break;
    out.push(cells);
  }
  return out;
}

export const many = (n: number) => n.toLocaleString("en");
export const size = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 ** 2
      ? `${(bytes / 1024).toFixed(0)} KB`
      : bytes < 1024 ** 3
        ? `${(bytes / 1024 ** 2).toFixed(1)} MB`
        : `${(bytes / 1024 ** 3).toFixed(1)} GB`;
