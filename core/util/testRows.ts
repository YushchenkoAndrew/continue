/** An entry of an outline. */
export interface Row {
  start: number;
  end: number;
  depth: number;
  kind: string;
  /** `Service.create`, for filters. */
  name: string;
  text: string;
}

const TITLED =
  /^\s*(?:await\s+)?((?:[A-Za-z_$][\w$]*)(?:\.\w+)*)(?:\([^)]*\))?\s*\(\s*(["'`])((?:(?!\2).){1,120})\2\s*,/;
const INDENTED =
  /^\s*(describe|context|it|specify)\s+(["'])(.{1,120}?)\2.*\bdo\b/;
const GROUPS = /^(describe|context|suite|feature)\b/;
const indentOf = (l: string) => l.length - l.trimStart().length;

/** Calls that are given a title and a block: `describe("…", () => {`, `it("…" do`. */
export function testRows(lines: string[]): Row[] {
  const rows: Row[] = [];
  const open: Row[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = TITLED.exec(lines[i]) ?? INDENTED.exec(lines[i]);
    if (!m) continue;
    const indent = indentOf(lines[i]);
    let end = i;
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].trim()) continue;
      const at = indentOf(lines[j]);
      if (at < indent) break;
      if (at === indent) {
        if (/^\s*([)}\]]|end\b)/.test(lines[j])) end = j;
        break;
      }
      end = j;
    }
    // a call on one line opens no block
    if (end === i) continue;
    while (open.length && open[open.length - 1].end < i + 1) open.pop();
    const kind = GROUPS.test(m[1]) ? "test group" : "test";
    const row = {
      start: i + 1,
      end: end + 1,
      depth: open.length,
      kind,
      name: m[3],
      text: `${kind} ${m[3]}`,
    };
    rows.push(row);
    open.push(row);
  }
  return rows;
}
