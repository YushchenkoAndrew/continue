/**
 * Reads CSV, TSV, JSON and JSONL files row by row, and says what was wrong with them. Nothing is put
 * right without a word: a value that is no number stays what it is.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import type { Cell } from "../database/types";
import { DataError } from "./types";

export const FORMATS: Record<string, "csv" | "tsv" | "json" | "jsonl"> = {
  ".csv": "csv",
  ".tsv": "tsv",
  ".tab": "tsv",
  ".json": "json",
  ".jsonl": "jsonl",
  ".ndjson": "jsonl",
};
const MAX_JSON = 200_000_000;
const MAX_COLUMNS = 1000;
/** Rows of one step, so that the editor is not held up. */
const BATCH = 500;

export interface ParseOptions {
  delimiter?: string;
  encoding?: string;
  /** Whether the first row has the names; found out when it is not given. */
  header?: boolean;
  maxRows: number;
}
export interface Parsed {
  names: string[];
  /** Batches of rows, each as long as `names`. */
  rows: AsyncGenerator<Cell[][]>;
  /** Complete only when all rows were read. */
  issues: () => string[];
  /** Set when there was more than `maxRows`. */
  cut: () => boolean;
  /** "CSV, separated by ;, windows-1251" */
  about: string;
}

export async function parseFile(
  file: string,
  o: ParseOptions,
): Promise<Parsed> {
  const format = FORMATS[path.extname(file).toLowerCase()];
  if (!format)
    throw new DataError(
      `${path.basename(file)}: only ${Object.keys(FORMATS).join(", ")} files and SQLite databases can be read as data.`,
    );
  const { size } = await fs.promises.stat(file);
  if (size === 0) throw new DataError(`${path.basename(file)} is empty.`);
  if (format === "json") return parseJson(file, size, o);
  if (format === "jsonl") return parseJsonl(file, o);
  return parseCsv(file, format, o);
}

// ------------------------------------------------------------------ text

async function headOf(file: string, bytes = 65_536): Promise<Buffer> {
  const f = await fs.promises.open(file);
  try {
    const b = Buffer.alloc(bytes);
    const { bytesRead } = await f.read(b, 0, bytes, 0);
    return b.subarray(0, bytesRead);
  } finally {
    await f.close();
  }
}

async function encodingOf(file: string, given?: string) {
  if (given) {
    try {
      return { name: new TextDecoder(given).encoding, guessed: false };
    } catch {
      throw new DataError(`There is no encoding "${given}".`);
    }
  }
  const head = await headOf(file);
  if (head[0] === 0xff && head[1] === 0xfe)
    return { name: "utf-16le", guessed: false };
  if (head[0] === 0xfe && head[1] === 0xff)
    return { name: "utf-16be", guessed: false };
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  try {
    for await (const c of fs.createReadStream(file))
      utf8.decode(c, { stream: true });
    utf8.decode();
    return { name: "utf-8", guessed: false };
  } catch {
    return { name: "windows-1252", guessed: true };
  }
}

async function* textOf(file: string, encoding: string): AsyncGenerator<string> {
  const d = new TextDecoder(encoding);
  for await (const c of fs.createReadStream(file, {
    highWaterMark: 256 * 1024,
  }))
    yield d.decode(c as Buffer, { stream: true });
  yield d.decode();
}

// ------------------------------------------------------------------ CSV

interface Row {
  cells: string[];
  line: number;
}

/**
 * RFC 4180, with \n, \r\n and \r as line ends, and any separator. The rows come in lists, one for each
 * piece of the text: handing over every row by itself takes longer than reading it.
 */
export async function* csvRows(
  text: AsyncIterable<string>,
  delimiter: string,
  open: { line?: number } = {},
): AsyncGenerator<Row[]> {
  let cells: string[] = [];
  let cell = "";
  let quoted = false;
  /** The last character was a quote inside of quotes: the end, or half of a "" */
  let maybeEnd = false;
  let wasCr = false;
  let line = 1;
  let started = 1;
  let any = false;
  let first = true;
  for await (let chunk of text) {
    if (first && chunk.length > 0) {
      chunk = chunk.replace(/^\ufeff/, "");
      first = false;
    }
    const rows: Row[] = [];
    let from = 0;
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk[i];
      if (quoted) {
        if (maybeEnd) {
          maybeEnd = false;
          if (c === '"') {
            cell += '"';
            from = i + 1;
            continue;
          }
          quoted = false;
          open.line = undefined;
          from = i;
          // and on as outside of quotes
        } else {
          if (c === '"') {
            cell += chunk.slice(from, i);
            maybeEnd = true;
          } else if (c === "\n") line++;
          continue;
        }
      }
      if (c === '"' && cell === "" && from === i) {
        quoted = true;
        any = true;
        open.line = line;
        from = i + 1;
      } else if (c === delimiter) {
        cells.push(cell + chunk.slice(from, i));
        cell = "";
        from = i + 1;
        any = true;
      } else if (c === "\n" || c === "\r") {
        if (c === "\n" && wasCr && from === i && !any && cells.length === 0) {
          wasCr = false;
          from = i + 1;
          continue;
        }
        cell += chunk.slice(from, i);
        // an empty line is no row
        if (any || cell !== "")
          rows.push({ cells: [...cells, cell], line: started });
        cells = [];
        cell = "";
        any = false;
        from = i + 1;
        line++;
        started = line;
        wasCr = c === "\r";
        continue;
      }
      wasCr = false;
    }
    if (!maybeEnd) cell += chunk.slice(from);
    if (rows.length > 0) yield rows;
  }
  if (any || cell !== "" || cells.length > 0)
    yield [{ cells: [...cells, cell], line: started }];
}

const NUMBER = /^\s*[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?\s*$/;
const LEADING_ZERO = /^\s*[+-]?0\d/;
const NOTHING = /^\s*(?:na|n\/a|null|none|nan|nil|-|--|\?|#n\/a)?\s*$/i;

async function sniffDelimiter(file: string, encoding: string) {
  const head = new TextDecoder(encoding).decode(await headOf(file));
  // the last line can be cut
  const text =
    head.length >= 30_000 ? head.slice(0, head.lastIndexOf("\n") + 1) : head;
  let best = { delimiter: ",", score: 0 };
  for (const delimiter of [",", ";", "\t", "|"]) {
    const widths = new Map<number, number>();
    let n = 0;
    for await (const rows of csvRows(one(text), delimiter))
      for (const r of rows.slice(0, 100 - n)) {
        widths.set(r.cells.length, (widths.get(r.cells.length) ?? 0) + 1);
        n++;
      }
    const [width, times] = [...widths].sort((a, b) => b[1] - a[1])[0] ?? [1, 0];
    // most rows as wide as each other, and wider than one
    const score = width > 1 ? times / n + Math.min(width, 20) / 100 : 0;
    if (score > best.score) best = { delimiter, score };
  }
  return best.delimiter;
}
async function* one(s: string) {
  yield s;
}

function uniqueNames(raw: string[], issues: string[]): string[] {
  const seen = new Set<string>();
  const out = raw.map((r, i) => {
    let name = r.replace(/\s+/g, " ").trim() || `column_${i + 1}`;
    // names in SQL do not know big and small letters
    for (let n = 2; seen.has(name.toLowerCase()); n++)
      name = `${r.trim() || `column_${i + 1}`}_${n}`;
    seen.add(name.toLowerCase());
    return name;
  });
  const changed = out.filter(
    (n, i) => n !== raw[i].replace(/\s+/g, " ").trim(),
  );
  if (changed.length > 0)
    issues.push(
      `${changed.length} columns had no name or the name of another one and are called ${changed.slice(0, 5).join(", ")}.`,
    );
  return out;
}

/** What is known of a column when all of it was seen once. */
class Kind {
  n = 0;
  numbers = 0;
  zeros = 0;
  long = 0;
  markers = new Map<string, number>();
  other: string[] = [];
  others = 0;
  comma = 0;
  see(v: string) {
    if (v === "") return;
    if (NUMBER.test(v)) {
      this.n++;
      this.numbers++;
      if (LEADING_ZERO.test(v)) this.zeros++;
      if (/^\s*[+-]?\d+\s*$/.test(v) && !Number.isSafeInteger(Number(v)))
        this.long++;
    } else if (NOTHING.test(v)) {
      const m = v.trim();
      this.markers.set(m, (this.markers.get(m) ?? 0) + 1);
    } else {
      this.n++;
      this.others++;
      if (this.other.length < 3 && !this.other.includes(v)) this.other.push(v);
      if (
        /^\s*[$€£¥₴]?\s*-?\d+(?:[,. ]\d{3})*(?:[.,]\d+)?\s*[%$€£¥₴]?\s*$/.test(
          v,
        )
      )
        this.comma++;
    }
  }
  /** Numbers, apart from a few that are not. */
  get numeric() {
    return (
      this.numbers > 0 &&
      this.zeros === 0 &&
      this.long === 0 &&
      this.numbers >= this.n * 0.8
    );
  }
}

async function parseCsv(
  file: string,
  format: "csv" | "tsv",
  o: ParseOptions,
): Promise<Parsed> {
  const issues: string[] = [];
  const encoding = await encodingOf(file, o.encoding);
  if (encoding.guessed)
    issues.push(
      `The file is not UTF-8 and was read as ${encoding.name}. If letters look wrong, give the right encoding, for example encoding="windows-1251".`,
    );
  const delimiter =
    o.delimiter === "\\t"
      ? "\t"
      : (o.delimiter ??
        (format === "tsv" ? "\t" : await sniffDelimiter(file, encoding.name)));
  if (delimiter.length !== 1 || delimiter === '"')
    throw new DataError("delimiter is one character.");
  const read = (open?: { line?: number }) =>
    csvRows(textOf(file, encoding.name), delimiter, open);

  // once to know the columns, once more to hand them over
  let first: string[] | undefined;
  let second: string[] | undefined;
  for await (const rows of read()) {
    for (const r of rows)
      if (!first) first = r.cells;
      else second ??= r.cells;
    if (second) break;
  }
  if (!first) throw new DataError(`${path.basename(file)} has no rows.`);
  if (first.length > MAX_COLUMNS)
    throw new DataError(
      `${first.length} columns are more than can be read (${MAX_COLUMNS}).`,
    );
  const looksLikeNames =
    first.every((c) => !NUMBER.test(c)) &&
    first.some((c) => c.trim() !== "") &&
    (second !== undefined || first.length > 1);
  const header = o.header ?? looksLikeNames;
  if (!header && o.header === undefined)
    issues.push(
      "The first row looks like data, so the columns are called column_1, column_2 … Give header=true if it has the names.",
    );
  const names = uniqueNames(
    header ? first : first.map((_, i) => `column_${i + 1}`),
    issues,
  );
  const kinds = names.map(() => new Kind());
  const open: { line?: number } = {};
  const wide = { short: 0, long: 0, at: 0 };
  let n = 0;
  let total = 0;
  for await (const rows of read(open)) {
    for (const r of rows) {
      if (header && n++ === 0) continue;
      if (++total > o.maxRows) break;
      if (r.cells.length !== names.length) {
        if (r.cells.length < names.length) wide.short++;
        else wide.long++;
        wide.at ||= r.line;
      }
      for (let i = 0; i < names.length; i++) kinds[i].see(r.cells[i] ?? "");
    }
    if (total > o.maxRows) break;
    await new Promise((done) => setImmediate(done));
  }
  if (open.line)
    issues.push(
      `A quote that is opened in line ${open.line} is never closed: what follows it was taken for one value.`,
    );
  if (wide.short)
    issues.push(
      `${wide.short} rows have fewer than ${names.length} values; the rest of them is missing (the first is line ${wide.at}).`,
    );
  if (wide.long)
    issues.push(
      `${wide.long} rows have more than ${names.length} values; what is too much was left out (line ${wide.at}). Is the separator right? It is ${JSON.stringify(delimiter)}.`,
    );
  names.forEach((name, i) => {
    const k = kinds[i];
    if (k.numeric && k.others > 0)
      issues.push(
        `${name}: ${k.others} values are no numbers (${k.other.map((v) => JSON.stringify(v.slice(0, 30))).join(", ")}); they are kept as text and left out of calculations.`,
      );
    if (!k.numeric && k.others > 0 && k.comma === 0 && k.numbers >= k.n / 2)
      issues.push(
        `${name}: ${k.numbers} of ${k.n} values are numbers, the others are not (${k.other.map((v) => JSON.stringify(v.slice(0, 30))).join(", ")}), so the column is text. Convert it in data_query: CASE WHEN ${name} GLOB '[0-9]*' THEN CAST(${name} AS REAL) END.`,
      );
    if (k.numeric && k.markers.size > 0)
      issues.push(
        `${name}: ${[...k.markers].map(([m, t]) => `${JSON.stringify(m)} × ${t}`).join(", ")} counted as missing.`,
      );
    if (k.numbers > 0 && k.zeros > 0 && k.others === 0)
      issues.push(`${name}: digits with zeros in front are kept as text.`);
    if (k.long > 0 && k.others === 0)
      issues.push(
        `${name}: whole numbers of more than 15 digits are kept as text, so that none is rounded.`,
      );
    if (!k.numeric && k.comma > 0 && k.comma + k.numbers >= k.n * 0.8)
      issues.push(
        `${name}: looks like amounts written as ${JSON.stringify(k.other[0])}; it is text. Convert it in data_query with replace() and CAST(… AS REAL).`,
      );
  });
  let cut = false;
  async function* rows(): AsyncGenerator<Cell[][]> {
    let batch: Cell[][] = [];
    let i = 0;
    let done = 0;
    for await (const list of read()) {
      for (const r of list) {
        if (header && i++ === 0) continue;
        if (++done > o.maxRows) {
          cut = true;
          break;
        }
        batch.push(
          names.map((_, c) => {
            const v = r.cells[c];
            if (v === undefined || v === "") return null;
            if (!kinds[c].numeric) return v;
            return NUMBER.test(v) ? Number(v) : NOTHING.test(v) ? null : v;
          }),
        );
        if (batch.length >= BATCH) {
          yield batch;
          batch = [];
        }
      }
      if (cut) break;
    }
    if (batch.length > 0) yield batch;
  }
  return {
    names,
    rows: rows(),
    issues: () => issues,
    cut: () => cut,
    about: `${format.toUpperCase()}, separated by ${delimiter === "\t" ? "tabs" : `"${delimiter}"`}, ${encoding.name}`,
  };
}

// ------------------------------------------------------------------ JSON

/** Objects inside of objects become `address.city`; lists stay as JSON text. */
function flat(
  value: Record<string, unknown>,
  out: Record<string, Cell> = {},
  before = "",
  depth = 0,
): Record<string, Cell> {
  for (const [k, v] of Object.entries(value)) {
    const name = before + k;
    if (v === null || v === undefined) out[name] ??= null;
    else if (typeof v === "object") {
      if (!Array.isArray(v) && depth < 3 && Object.keys(v).length > 0)
        flat(v as Record<string, unknown>, out, `${name}.`, depth + 1);
      else out[name] = JSON.stringify(v);
    } else out[name] = typeof v === "boolean" ? String(v) : (v as Cell);
  }
  return out;
}

function fromObjects(
  all: Record<string, Cell>[],
  issues: string[],
  about: string,
  cut: boolean,
): Parsed {
  const raw = new Set<string>();
  for (const r of all) for (const k of Object.keys(r)) raw.add(k);
  if (raw.size === 0) throw new DataError("The objects in it are empty.");
  if (raw.size > MAX_COLUMNS)
    throw new DataError(
      `The objects have ${raw.size} different keys, more than can be columns (${MAX_COLUMNS}). Is one of them a list of things by their id?`,
    );
  const keys = [...raw];
  const names = uniqueNames(keys, issues);
  async function* rows(): AsyncGenerator<Cell[][]> {
    for (let i = 0; i < all.length; i += BATCH) {
      yield all.slice(i, i + BATCH).map((r) => keys.map((k) => r[k] ?? null));
      await new Promise((done) => setImmediate(done));
    }
  }
  return { names, rows: rows(), issues: () => issues, cut: () => cut, about };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

async function parseJson(
  file: string,
  size: number,
  o: ParseOptions,
): Promise<Parsed> {
  if (size > MAX_JSON)
    throw new DataError(
      `${path.basename(file)} is too large to be read as one JSON value (${Math.round(size / 1e6)} MB). JSONL is read line by line.`,
    );
  const issues: string[] = [];
  let value: unknown;
  let text = "";
  for await (const t of textOf(file, (await encodingOf(file, o.encoding)).name))
    text += t;
  try {
    value = JSON.parse(text.replace(/^\ufeff/, ""));
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const at = Number(/position (\d+)/.exec(message)?.[1]);
    throw new DataError(
      `${path.basename(file)} is not valid JSON: ${message}${at >= 0 ? ` (line ${text.slice(0, at).split("\n").length})` : ""}.${/^\s*\{[^\n]*\}\s*\n\s*\{/.test(text) ? " It looks like JSONL, one object in each line: rename it to .jsonl." : ""}`,
    );
  }
  let where = "";
  if (isObject(value)) {
    const lists = Object.entries(value).filter(
      ([, v]) => Array.isArray(v) && v.some(isObject),
    );
    if (lists.length === 0)
      throw new DataError(
        `${path.basename(file)} is one object without a list of records in it (keys: ${Object.keys(value).slice(0, 10).join(", ")}). Read it as a file.`,
      );
    const [name, list] = lists.sort(
      (a, b) => (b[1] as []).length - (a[1] as []).length,
    )[0];
    where = `, the list "${name}"`;
    if (lists.length > 1)
      issues.push(
        `There are more lists in it: ${lists
          .slice(1)
          .map(([k]) => k)
          .join(", ")}.`,
      );
    value = list;
  }
  if (!Array.isArray(value))
    throw new DataError(`${path.basename(file)} is no list of records.`);
  return fromList(value, issues, `JSON${where}`, o);
}

function fromList(
  list: unknown[],
  issues: string[],
  about: string,
  o: ParseOptions,
) {
  const records = list.filter(isObject);
  if (records.length === 0) {
    if (list.length === 0) throw new DataError("The list in it is empty.");
    // a list of plain values is one column
    return fromObjects(
      list.slice(0, o.maxRows).map((value) => flat({ value })),
      issues,
      about,
      list.length > o.maxRows,
    );
  }
  if (records.length < list.length)
    issues.push(
      `${list.length - records.length} entries are no objects and were left out.`,
    );
  return fromObjects(
    records.slice(0, o.maxRows).map((r) => flat(r)),
    issues,
    about,
    records.length > o.maxRows,
  );
}

async function parseJsonl(file: string, o: ParseOptions): Promise<Parsed> {
  const issues: string[] = [];
  const all: unknown[] = [];
  let bad = 0;
  let firstBad = 0;
  let line = 0;
  let rest = "";
  let size = 0;
  const take = (l: string) => {
    line++;
    if (!l.trim()) return;
    try {
      all.push(JSON.parse(l));
    } catch {
      bad++;
      firstBad ||= line;
    }
  };
  for await (const t of textOf(
    file,
    (await encodingOf(file, o.encoding)).name,
  )) {
    size += t.length;
    const lines = (
      rest + (line === 0 && rest === "" ? t.replace(/^\ufeff/, "") : t)
    ).split(/\r?\n/);
    rest = lines.pop() ?? "";
    lines.forEach(take);
    if (all.length > o.maxRows || size > MAX_JSON * 2) break;
  }
  if (all.length <= o.maxRows) take(rest);
  if (bad > 0)
    issues.push(
      `${bad} lines are no valid JSON and were left out (the first is line ${firstBad}).`,
    );
  if (all.length === 0)
    throw new DataError(`${path.basename(file)}: no line of it is valid JSON.`);
  return fromList(all, issues, "JSONL", o);
}
