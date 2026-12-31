/**
 * SQL cut into words, so that strings, names and comments are not taken for something else. It finds
 * out how many statements there are, what the first one does and to which table, and brings parameters
 * into the form of the database. It is NOT what keeps a query from writing: the read-only transaction
 * and the read-only file handle do that (postgres.ts, sqlite.ts).
 */
import type { DatabaseKind, TableRef } from "./types";

export interface Token {
  kind: "word" | "name" | "string" | "param" | "number" | "op";
  /** Words in lower case; names without their quotes. */
  text: string;
  at: number;
  end: number;
}

export class SqlError extends Error {}

export function tokens(sql: string, db: DatabaseKind): Token[] {
  const out: Token[] = [];
  let i = 0;
  const push = (kind: Token["kind"], text: string, end: number) => {
    out.push({ kind, text, at: i, end });
    i = end;
  };
  /** The end of something in quotes, where the quote twice stands for itself. */
  const closing = (quote: string, from: number, backslash = false): number => {
    for (let j = from; j < sql.length; j++) {
      if (backslash && sql[j] === "\\") j++;
      else if (sql[j] === quote) {
        if (sql[j + 1] !== quote) return j + 1;
        j++;
      }
    }
    throw new SqlError(
      `The SQL ends inside ${quote === "'" ? "a string" : "a quoted name"} that begins at character ${from}.`,
    );
  };
  while (i < sql.length) {
    const c = sql[i];
    const rest = sql.slice(i, i + 80);
    if (/\s/.test(c)) i++;
    else if (rest.startsWith("--")) {
      const end = sql.indexOf("\n", i);
      i = end < 0 ? sql.length : end;
    } else if (rest.startsWith("/*")) {
      let depth = 1;
      let j = i + 2;
      for (; j < sql.length && depth > 0; j++) {
        if (sql.startsWith("*/", j)) {
          depth--;
          j++;
        } else if (db === "postgres" && sql.startsWith("/*", j)) {
          depth++;
          j++;
        }
      }
      if (depth > 0) throw new SqlError("The SQL ends inside a comment.");
      i = j;
    } else if (c === "'") push("string", "", closing("'", i + 1));
    else if (db === "postgres" && /^e'/i.test(rest))
      push("string", "", closing("'", i + 2, true));
    else if (db === "postgres" && /^\$(?:[A-Za-z_]\w*)?\$/.test(rest)) {
      const tag = /^\$(?:[A-Za-z_]\w*)?\$/.exec(rest)![0];
      const end = sql.indexOf(tag, i + tag.length);
      if (end < 0) throw new SqlError(`The SQL ends inside ${tag} … ${tag}.`);
      push("string", "", end + tag.length);
    } else if (c === '"' || (c === "`" && db === "sqlite")) {
      const end = closing(c, i + 1);
      push(
        "name",
        sql
          .slice(i + 1, end - 1)
          .split(c + c)
          .join(c),
        end,
      );
    } else if (c === "[" && db === "sqlite") {
      const end = sql.indexOf("]", i);
      if (end < 0) throw new SqlError("The SQL ends inside [ … ].");
      push("name", sql.slice(i + 1, end), end + 1);
    } else if (/^\$\d+/.test(rest) || /^\?\d*/.test(rest)) {
      push(
        "param",
        /^[$?]\d*/.exec(rest)![0],
        i + /^[$?]\d*/.exec(rest)![0].length,
      );
    } else if (rest.startsWith("::")) push("op", "::", i + 2);
    else if (/^[:@]\w+/.test(rest) && /[A-Za-z_]/.test(sql[i + 1]))
      push("param", /^.\w+/.exec(rest)![0], i + /^.\w+/.exec(rest)![0].length);
    else if (/[A-Za-z_\u0080-\uffff]/.test(c)) {
      const word = /^[\w$\u0080-\uffff]+/.exec(sql.slice(i))![0];
      push("word", word.toLowerCase(), i + word.length);
    } else if (/\d/.test(c))
      push(
        "number",
        "",
        i + /^[\d.]+(?:e[+-]?\d+)?/i.exec(sql.slice(i))![0].length,
      );
    else push("op", c, i + 1);
  }
  return out;
}

export interface Statement {
  /** Without the semicolon at the end. */
  text: string;
  tokens: Token[];
}

/** One statement, or an error that says why not. */
export function oneStatement(sql: string, db: DatabaseKind): Statement {
  const all = tokens(sql, db);
  const list: Token[][] = [[]];
  for (const t of all)
    if (t.kind === "op" && t.text === ";") list.push([]);
    else list.at(-1)!.push(t);
  const full = list.filter((s) => s.length > 0);
  if (full.length === 0) throw new SqlError("`sql` is empty.");
  if (full.length > 1)
    throw new SqlError(
      `One statement at a time: this has ${full.length}. Send them one by one.`,
    );
  const [s] = full;
  const from = s[0].at;
  return {
    text: sql.slice(from, s.at(-1)!.end),
    tokens: s.map((t) => ({ ...t, at: t.at - from, end: t.end - from })),
  };
}

const WRITES = new Set([
  "insert",
  "update",
  "delete",
  "replace",
  "merge",
  "truncate",
  "create",
  "alter",
  "drop",
]);
const READS = new Set(["select", "with", "values", "table"]);

/** The word that says what the statement does; for WITH the one behind the definitions. */
export function verbOf(s: Statement): string {
  const first = s.tokens.find((t) => t.text !== "(");
  if (first?.kind !== "word") return "";
  if (first.text !== "with") return first.text;
  let depth = 0;
  for (const t of s.tokens.slice(1)) {
    if (t.text === "(" && t.kind === "op") depth++;
    else if (t.text === ")" && t.kind === "op") depth--;
    else if (
      depth === 0 &&
      t.kind === "word" &&
      (READS.has(t.text) || WRITES.has(t.text))
    )
      return t.text;
  }
  return "with";
}

export const isRead = (s: Statement) => READS.has(verbOf(s));

/** Kinds of objects that can be made, changed and removed; not users, databases or extensions. */
const OBJECTS = new Set([
  "table",
  "index",
  "view",
  "schema",
  "type",
  "sequence",
]);

export interface WriteFacts {
  verb: string;
  /** "Insert into", "Drop table" … */
  action: string;
  target: TableRef;
  /** What cannot be undone, or touches more than one may think. */
  warnings: string[];
  /** Behind WHERE, for counting what it is about. */
  where?: string;
  /** Of UPDATE and DELETE without FROM, USING or joins: the simple form that can be counted. */
  simple?: boolean;
  /** Changes the structure, not rows. */
  structure: boolean;
}

/** What a write does; an error for what is no write or not allowed here. */
export function writeFacts(s: Statement, db: DatabaseKind): WriteFacts {
  const verb = verbOf(s);
  if (READS.has(verb))
    throw new SqlError("This only reads: use db_query for it.");
  if (!WRITES.has(verb))
    throw new SqlError(
      `${verb.toUpperCase() || "This"} cannot be run here. db_write takes INSERT, UPDATE, DELETE, ${db === "sqlite" ? "REPLACE" : "MERGE, TRUNCATE"}, and CREATE, ALTER or DROP of tables, indexes, views, schemas, types and sequences. The transaction is handled by the tool.`,
    );
  let depth = 0;
  const top = s.tokens.filter((t) => {
    if (t.kind === "op" && t.text === ")") depth--;
    const here = depth === 0;
    if (t.kind === "op" && t.text === "(") depth++;
    return here;
  });
  const start = top.findIndex((t) => t.kind === "word" && t.text === verb);
  let i = start + 1;
  const is = (...w: string[]) =>
    top[i]?.kind === "word" && w.includes(top[i].text);
  let object = "table";
  const structure = ["create", "alter", "drop"].includes(verb);
  if (structure) {
    while (
      is(
        "or",
        "replace",
        "temp",
        "temporary",
        "unique",
        "unlogged",
        "materialized",
        "recursive",
        "virtual",
      )
    )
      i++;
    object = top[i]?.kind === "word" ? top[i].text : "";
    if (!OBJECTS.has(object))
      throw new SqlError(
        `${verb.toUpperCase()} ${object.toUpperCase()} is not done from here. Tables, indexes, views, schemas, types and sequences are.`,
      );
    i++;
    if (is("concurrently"))
      throw new SqlError(
        "CONCURRENTLY does not work inside a transaction, and every write here is one.",
      );
  }
  while (
    is(
      "into",
      "from",
      "table",
      "only",
      "if",
      "not",
      "exists",
      "or",
      "ignore",
      "replace",
      "rollback",
      "abort",
      "fail",
    )
  )
    i++;
  let target = nameAt(top, i, s.text, db);
  if (object === "index" && verb === "create") {
    const on = top.findIndex(
      (t, n) => n >= i && t.kind === "word" && t.text === "on",
    );
    if (on > 0) {
      i = on + 1;
      if (is("only")) i++;
      target = nameAt(top, i, s.text, db);
    }
  }
  if (!target) throw new SqlError("It is not clear which table this changes.");
  const at = top.findIndex(
    (t, n) => n > start && t.kind === "word" && t.text === "where",
  );
  const where = at < 0 ? undefined : s.text.slice(top[at].end).trim();
  const more = top.some(
    (t, n) =>
      n > start + 2 &&
      t.kind === "word" &&
      ["from", "using", "join", "returning", "limit", "order"].includes(t.text),
  );
  const warnings: string[] = [];
  if (verb === "drop")
    warnings.push(
      `Removes the ${object} ${showTable(target)} with all that is in it.`,
    );
  if (verb === "truncate")
    warnings.push(`Removes every row of ${showTable(target)}.`);
  if ((verb === "delete" || verb === "update") && at < 0)
    warnings.push(
      `There is no WHERE: every row of ${showTable(target)} is ${verb === "delete" ? "deleted" : "changed"}.`,
    );
  if (top.some((t) => t.kind === "word" && t.text === "cascade"))
    warnings.push("CASCADE: what depends on it goes as well.");
  if (
    verb === "alter" &&
    top.some((t) => t.kind === "word" && t.text === "drop")
  )
    warnings.push("Drops a part of the table, with its data.");
  if (db === "sqlite" && s.tokens.some((t) => t.text === "load_extension"))
    throw new SqlError("load_extension is not available here.");
  const words: Record<string, string> = {
    insert: "Insert into",
    replace: "Insert or replace in",
    merge: "Merge into",
    update: "Update",
    delete: "Delete from",
    truncate: "Empty",
  };
  return {
    verb,
    action: words[verb] ?? `${verb[0].toUpperCase()}${verb.slice(1)} ${object}`,
    target,
    warnings,
    where,
    simple:
      (verb === "update" || verb === "delete") &&
      !more &&
      s.tokens[0].text === verb,
    structure: structure || verb === "truncate",
  };
}

function nameAt(
  top: Token[],
  i: number,
  sql: string,
  db: DatabaseKind,
): TableRef | undefined {
  const isName = (t?: Token) => t?.kind === "word" || t?.kind === "name";
  // PostgreSQL makes names without quotes small, SQLite keeps them as they are written
  const name = (t: Token) =>
    t.kind === "word" && db === "sqlite" ? sql.slice(t.at, t.end) : t.text;
  if (!isName(top[i])) return undefined;
  if (top[i + 1]?.text === "." && isName(top[i + 2]))
    return { schema: name(top[i]), name: name(top[i + 2]) };
  return { name: name(top[i]) };
}

export const showTable = (t: TableRef) =>
  t.schema && t.schema !== "main" ? `${t.schema}.${t.name}` : t.name;

/** Without the schema that is meant when none is named. */
export const shortTable = (t: TableRef) =>
  t.schema && t.schema !== "main" && t.schema !== "public"
    ? `${t.schema}.${t.name}`
    : t.name;

const RESERVED =
  /^(all|and|any|as|asc|between|by|case|check|column|constraint|create|default|desc|distinct|else|end|except|exists|foreign|for|from|full|grant|group|having|in|index|inner|intersect|into|is|join|left|like|limit|not|null|offset|on|or|order|outer|primary|references|right|select|table|then|to|union|unique|user|using|values|when|where|with)$/i;
/** As it is written in SQL: with quotes only where it does not work without them. */
export const written = (name: string, db: DatabaseKind) =>
  (db === "postgres" ? /^[a-z_][a-z0-9_$]*$/ : /^[A-Za-z_]\w*$/).test(name) &&
  !RESERVED.test(name)
    ? name
    : quoted(name);
export const writtenTable = (t: TableRef, db: DatabaseKind) =>
  t.schema && t.schema !== "main" && t.schema !== "public"
    ? `${written(t.schema, db)}.${written(t.name, db)}`
    : written(t.name, db);

/** A name as it has to be written, whatever is in it. */
export const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`;
export const quotedTable = (t: TableRef) =>
  t.schema ? `${quoted(t.schema)}.${quoted(t.name)}` : quoted(t.name);

/**
 * The parameters in the form of the database, whichever way they were written: `$1`, `?`, `?1`,
 * `:name` or `@name`, with a list or an object of values.
 */
export function withParams(
  s: Statement,
  given: unknown,
  db: DatabaseKind,
): { text: string; values: unknown[] } {
  const marks = s.tokens.filter((t) => t.kind === "param");
  const named = given && typeof given === "object" && !Array.isArray(given);
  const list = Array.isArray(given) ? given : [];
  // `?` is also an operator of jsonb: then nothing was meant to be filled in
  if (
    db === "postgres" &&
    list.length === 0 &&
    !named &&
    marks.every((m) => m.text === "?")
  )
    return { text: s.text, values: [] };
  const values: unknown[] = [];
  const place = new Map<string, number>();
  let next = 0;
  let text = "";
  let from = 0;
  for (const m of marks) {
    let key: string;
    let value: unknown;
    if (/^[:@]/.test(m.text)) {
      key = m.text.slice(1);
      const all = given as Record<string, unknown>;
      if (!named || !(key in all))
        throw new SqlError(
          `There is no value for ${m.text}. params is an object then: {"${key}": …}.`,
        );
      value = all[key];
    } else {
      const n = m.text === "?" ? ++next : Number(m.text.slice(1));
      key = `#${n}`;
      if (n < 1 || n > list.length)
        throw new SqlError(
          `The SQL uses parameter ${n}, but params has ${list.length === 0 ? "no values" : `${list.length}`}.`,
        );
      value = list[n - 1];
    }
    if (!place.has(key)) {
      values.push(valueOf(value));
      place.set(key, values.length);
    }
    text +=
      s.text.slice(from, m.at) +
      (db === "postgres" ? "$" : "?") +
      place.get(key);
    from = m.end;
  }
  const count = named ? Object.keys(given as object).length : list.length;
  if (count > place.size)
    throw new SqlError(
      `params has ${count} values, the SQL uses ${place.size} of them.`,
    );
  return { text: text + s.text.slice(from), values };
}

function valueOf(v: unknown): unknown {
  if (v === undefined || v === null) return null;
  if (["string", "number", "boolean"].includes(typeof v)) return v;
  return JSON.stringify(v);
}

/** Functions of PostgreSQL that reach out of the transaction: a read-only one does not hold them back. */
const REACH_OUT =
  /^(pg_(terminate|cancel)_backend|pg_read_(binary_)?file|pg_ls_\w+|pg_stat_file|pg_reload_conf|pg_rotate_logfile|pg_switch_wal|pg_(try_)?advisory_\w*lock\w*|pg_notify|pg_logical_\w+|pg_(create|drop)_\w+|lo_\w+|dblink\w*|set_config|pg_promote|pg_wal_replay_\w+|query_to_xml\w*)$/;

/** A function of a read that does more than read, if the server would let it. */
export function reachesOut(s: Statement): string | undefined {
  return s.tokens.find(
    (t, i) =>
      (t.kind === "word" || t.kind === "name") &&
      REACH_OUT.test(t.text.toLowerCase()) &&
      s.tokens[i + 1]?.text === "(",
  )?.text;
}
