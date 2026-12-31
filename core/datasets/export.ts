import * as fs from "node:fs";
import * as path from "node:path";

import { quoted } from "../database/sql";
import type { Cell } from "../database/types";
import { joinLines } from "../util/joinLines";
import { reportOf } from "./report";
import { csvCell, separated } from "./separated";
import { withoutPrivate } from "./show";
import { DatasetStore } from "./store";
import { DataError, Dataset } from "./types";

export const EXPORTS = ["csv", "tsv", "json", "jsonl", "md"] as const;
export type ExportFormat = (typeof EXPORTS)[number];
const PAGE = 5000;

const mdCell = (v: Cell) =>
  v === null ? "" : joinLines(String(v).replace(/\|/g, "\\|"), " ");

async function* pieces(
  set: Dataset,
  format: ExportFormat,
  toolCallId?: string,
) {
  const names = set.columns.map((c) => c.name);
  const d = format === "tsv" ? "\t" : ",";
  if (format === "csv" || format === "tsv")
    yield `${names.map((n) => csvCell(n, d)).join(d)}\n`;
  if (format === "md")
    yield `| ${names.map(mdCell).join(" | ")} |\n|${" --- |".repeat(names.length)}\n`;
  if (format === "json") yield "[";
  let at = 0;
  for (;;) {
    const rows = await DatasetStore.getInstance().ask(
      `SELECT rowid AS "_rowid", ${names.map((n, i) => `${quoted(n)} AS c${i}`).join(", ")} FROM ${quoted(set.name)} WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE}`,
      [at],
      toolCallId,
    );
    if (rows.length === 0) break;
    const lines = rows.map((r) => {
      const cells = names.map((_, i) => r[`c${i}`] as Cell);
      if (format === "csv" || format === "tsv")
        return cells.map((c) => csvCell(c, d)).join(d);
      if (format === "md") return `| ${cells.map(mdCell).join(" | ")} |`;
      return JSON.stringify(
        Object.fromEntries(names.map((n, i) => [n, cells[i]])),
      );
    });
    yield format === "json"
      ? `${at === 0 ? "\n  " : ",\n  "}${lines.join(",\n  ")}`
      : `${lines.join("\n")}\n`;
    at = rows.at(-1)._rowid;
  }
  if (format === "json") yield "\n]\n";
}

/** Writes next to the place first, so a file is there completely or as it was. */
export async function exportTo(
  file: string,
  what: { set: Dataset; format: ExportFormat } | { report: string },
  toolCallId?: string,
): Promise<number> {
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  try {
    if ("report" in what) {
      const r = reportOf(what.report);
      if (!r) throw new DataError(`There is no ${what.report} any more.`);
      await fs.promises.writeFile(tmp, `${r.markdown}\n`);
    } else {
      const out = await fs.promises.open(tmp, "w");
      try {
        for await (const p of pieces(what.set, what.format, toolCallId))
          await out.write(p);
      } finally {
        await out.close();
      }
    }
    const { size } = await fs.promises.stat(tmp);
    await fs.promises.rename(tmp, file);
    return size;
  } catch (e) {
    await fs.promises.rm(tmp, { force: true });
    throw e;
  }
}

/** A part of a dataset as the chat shows it. */
export interface TablePart {
  name: string;
  key: string;
  columns: string[];
  sort?: { column: string; desc?: boolean };
}
/** What goes through the window at once; larger ones are for data_export, which writes piece by piece. */
const MAX_TEXT = 20_000_000;

/** Like the store has it, without the values that the chat does not show either. */
export async function pageOf(
  o: TablePart & { offset: number; limit: number },
): Promise<Cell[][] | undefined> {
  const rows = await DatasetStore.getInstance().page(o, o);
  return (
    rows &&
    withoutPrivate(
      o.columns.map((name) => ({ name })),
      rows,
    ).rows
  );
}

export async function textOf(
  o: TablePart & { names: string[]; format: "csv" | "tsv" },
): Promise<string | undefined> {
  const out: string[] = [separated([o.names], o.format)];
  let size = 0;
  for (let offset = 0; ; offset += PAGE) {
    const rows = await pageOf({ ...o, offset, limit: PAGE });
    if (!rows) return undefined;
    if (rows.length > 0) out.push(separated(rows, o.format));
    size += out.at(-1)!.length;
    if (size > MAX_TEXT)
      throw new DataError(
        "That is more than 20 MB. Ask the agent to write it to a file (data_export).",
      );
    if (rows.length < PAGE) return out.join("");
  }
}
