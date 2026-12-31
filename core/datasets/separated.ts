import type { Cell } from "../database/types";
import { joinLines } from "../util/joinLines";

/** Shared by core and chat: nothing of Node. */
export const csvCell = (v: Cell, d: string) => {
  if (v === null) return "";
  const s = String(v);
  return s.includes(d) || /["\r\n]/.test(s) || s !== s.trim()
    ? `"${s.replace(/"/g, '""')}"`
    : s;
};
export const separated = (rows: Cell[][], format: "csv" | "tsv") => {
  const d = format === "tsv" ? "\t" : ",";
  return rows.map((r) => `${r.map((c) => csvCell(c, d)).join(d)}\n`).join("");
};
export const markdownTable = (names: string[], rows: Cell[][]) =>
  [names, names.map(() => "---"), ...rows]
    .map(
      (r) =>
        `| ${r
          .map((v) =>
            v === null ? "" : joinLines(String(v).replace(/\|/g, "\\|"), " "),
          )
          .join(" | ")} |`,
    )
    .join("\n");
