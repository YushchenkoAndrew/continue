import type { Tool } from "..";
import { ContinueError, ContinueErrorReason } from "../util/errors";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames as T } from "./builtIn";
import { normalizeEditArgs } from "./editArgs";

/**
 * The arguments of a built-in tool against what the tool says it takes.
 *
 * Every tool goes through this, before the user is asked and before anything runs. A value is put
 * into the type of the schema where it can only mean one thing ("3" is 3, one file is a list of
 * one). Everything else is an error that names the argument and what belongs there: a default in
 * place of a value the model did send would run something it did not ask for.
 */

const PATH = ["path", "file_path", "filePath", "file", "filename"];
const FROM = ["start_line", "startline", "start", "from"];
const TO = ["end_line", "endline", "end", "to"];
const LIMIT = ["max_results", "maxResults", "max_count", "count"];

/** Other names the same argument goes by, for the tools that only look. */
const NAMES: Record<string, Record<string, string[]>> = {
  [T.ReadFile]: { filepath: PATH, startLine: FROM, endLine: TO },
  [T.ReadFileRange]: { filepath: PATH, startLine: FROM, endLine: TO },
  [T.FileOutline]: { filepath: PATH },
  [T.ReadSymbol]: { filepath: PATH, symbol: ["name", "symbolName"] },
  [T.LSTool]: { dirPath: ["path", "directory", "dir", "dir_path", "folder"] },
  [T.ViewSubdirectory]: { directory_path: ["path", "directory", "dirPath"] },
  [T.GrepSearch]: { query: ["pattern", "regex", "search"] },
  [T.FileGlobSearch]: { pattern: ["glob", "query"] },
  [T.RunTerminalCommand]: { command: ["cmd"] },
  [T.DependencyGraph]: { target: ["filepath", ...PATH] },
  [T.GitBlame]: { start_line: ["startLine"], end_line: ["endLine"] },
  [T.GitLog]: { limit: LIMIT },
  [T.GitSearchCommits]: { limit: LIMIT },
  [T.GitFileHistory]: { limit: LIMIT, path: ["filepath", "file_path", "file"] },
  [T.FindCapabilities]: { query: ["task", "search", "goal", "need"] },
  [T.DbFindConfig]: { search: ["query"] },
  [T.DbUseConfig]: { config: ["name", "configuration"] },
  [T.DbProject]: { table: ["model", "table_name", "tableName", "name"] },
  [T.DbSchematic]: {
    task: ["query", "question"],
    from: ["from_table", "source"],
    to: ["to_table", "target", "destination"],
  },
  [T.ProjectInspect]: { name: ["feature", "package", "query", "search"] },
  [T.ApiInspect]: { endpoint: ["path", "route"], search: ["query"] },
  [T.ApiRequest]: { body: ["data", "json", "payload"] },
  [T.GitInspect]: {
    path: ["filepath", "file_path", "file"],
    symbol: ["name", "function"],
  },
  [T.TestInspect]: { text: ["error", "message", "stack"], name: ["test"] },
  [T.SystemInspect]: { name: ["service", "process"], ports: ["port"] },
  [T.FileInspect]: {
    path: ["filepath", "file_path", "file"],
    name: ["section", "heading"],
    with: ["other", "compare_with"],
  },
};
const SHOWN = {
  source: ["dataset", "file", "path"],
  sql: ["query"],
  data: ["rows", "values", "dataPoints"],
  from: ["data_source", "origin"],
  note: ["subtitle", "description", "explanation", "caption"],
};
NAMES[T.DataChart] = {
  ...SHOWN,
  type: ["chart_type", "chartType", "kind"],
  x: ["xKey", "x_key", "category", "column"],
  y: ["yKey", "y_key", "value", "metric"],
  group: ["group_by", "groupBy", "hue", "color"],
  x_format: ["xFormat"],
};
NAMES[T.DataTable] = { ...SHOWN, sort: ["order_by", "orderBy", "sort_by"] };

/**
 * Chart libraries write a series as {dataKey, label}, and models have read a lot of that. It says
 * the same as `y` with `labels`. A list of names or an object of columns is put into the form of the tool.
 */
function chartArgs(name: string, given: Args): Args {
  if (name !== T.DataChart && name !== T.DataTable) return given;
  const args = { ...given };
  const labels: Args = { ...(isObject(args.labels) ? args.labels : {}) };
  const listOf = (list: unknown) => {
    if (!Array.isArray(list)) return undefined;
    const names = list.map((s) => {
      if (typeof s === "string") return s;
      if (!isObject(s)) return undefined;
      const key = s.dataKey ?? s.key ?? s.column ?? s.field ?? s.name;
      const label =
        s.label ?? s.header ?? (s.name !== key ? s.name : undefined);
      if (typeof key === "string" && typeof label === "string")
        labels[key] ??= label;
      return typeof key === "string" ? key : undefined;
    });
    return names.every((n) => n !== undefined) ? names : undefined;
  };
  const of = name === T.DataChart ? "series" : "columns";
  const names = listOf(args[of]);
  if (names && name === T.DataTable) args.columns = names;
  if (names && name === T.DataChart && isMissing(args.y)) {
    args.y = names;
    delete args.series;
  }
  if (Object.keys(labels).length > 0) args.labels = labels;
  // {"month": [...], "revenue": [...]}: columns instead of rows
  const d = args.data;
  if (isObject(d) && Object.values(d).length > 0) {
    const cols = Object.entries(d);
    const n = Array.isArray(cols[0][1]) ? cols[0][1].length : -1;
    if (cols.every(([, v]) => Array.isArray(v) && v.length === n))
      args.data = Array.from({ length: n }, (_, i) =>
        Object.fromEntries(cols.map(([k, v]) => [k, v[i]])),
      );
  }
  return args;
}

for (const name of [
  T.FindDefinition,
  T.FindReferences,
  T.GetTypeDefinition,
  T.GetImplementations,
  T.GetHoverInfo,
  T.GetCallHierarchy,
  T.RenameSymbol,
])
  NAMES[name] = { filepath: PATH };

/** Used between parts of the extension, not told to the model. */
const INTERNAL: Record<string, string[]> = {
  [T.ReadFile]: ["exact"],
  [T.GrepSearch]: ["splitByFile"],
};

/** What models add to any call to say why: it changes nothing. */
const ONLY_WORDS =
  /^(purpose|explanation|description|reason|reasoning|thoughts?|comment|toolSummary|requestSmartEdit|instructions?)$/i;

const EDIT_TOOLS: ReadonlySet<string> = new Set([
  T.MultiEdit,
  T.SingleFindAndReplace,
  T.ReplaceLines,
  T.InsertLines,
  T.ApplyPatch,
  T.CreateNewFile,
  T.EditExistingFile,
]);

/** Missing, the tool itself says more about them than that. */
const OWN_MESSAGE = new Set(["edits", "patch"]);

type Args = Record<string, any>;
interface Schema {
  type?: string | string[];
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  enum?: unknown[];
}

const isObject = (x: unknown): x is Args =>
  !!x && typeof x === "object" && !Array.isArray(x);
const isMissing = (x: unknown) => x === undefined || x === null;

const shown = (x: unknown) => {
  const s = typeof x === "string" ? `"${x}"` : JSON.stringify(x);
  return s.length > 60 ? `${s.slice(0, 60)}…` : s;
};

class NotValid extends Error {}

function typed(value: unknown, schema: Schema, at: string): unknown {
  if (Array.isArray(schema.type)) {
    // one of several types: the first that fits as it is, else the first it can be put into
    let first: unknown;
    for (const type of schema.type) {
      try {
        const v = typed(value, { ...schema, type }, at);
        if (v === value) return v;
        first ??= v;
      } catch (e) {
        if (!(e instanceof NotValid)) throw e;
      }
    }
    if (first !== undefined) return first;
    throw new NotValid(
      `\`${at}\` must be ${schema.type.join(" or ")}, not ${shown(value)}`,
    );
  }
  const wrong = (what: string) =>
    new NotValid(`\`${at}\` must be ${what}, not ${shown(value)}`);
  switch (schema.type) {
    case "string": {
      if (typeof value === "number" || typeof value === "boolean")
        value = String(value);
      if (typeof value !== "string") throw wrong("text");
      if (schema.enum && !schema.enum.includes(value)) {
        const same = schema.enum.find(
          (e) => String(e).toLowerCase() === String(value).trim().toLowerCase(),
        );
        if (same === undefined)
          throw wrong(`one of ${schema.enum.map((e) => `"${e}"`).join(", ")}`);
        return same;
      }
      return value;
    }
    case "integer":
    case "number": {
      const n =
        typeof value === "string" && /^\s*-?\d+(\.0*)?\s*$/.test(value)
          ? Number(value)
          : value;
      // every number of the built-in tools counts something: lines, results, steps
      if (typeof n !== "number" || !Number.isSafeInteger(n))
        throw wrong("a whole number");
      return n;
    }
    case "boolean": {
      const word =
        typeof value === "string" ? value.trim().toLowerCase() : value;
      if (word === true || word === "true") return true;
      if (word === false || word === "false") return false;
      throw wrong("true or false");
    }
    case "array": {
      let list = value;
      if (typeof list === "string" && /^\s*\[/.test(list)) {
        try {
          list = JSON.parse(list);
        } catch {
          throw wrong("a list");
        }
      }
      if (!Array.isArray(list)) {
        if (typeof list === "string" && !list.trim()) return [];
        list = [list];
      }
      const { items } = schema;
      return items
        ? (list as unknown[]).map((x, i) => typed(x, items, `${at}[${i}]`))
        : list;
    }
    case "object": {
      let object = value;
      if (typeof object === "string" && /^\s*\{/.test(object)) {
        try {
          object = JSON.parse(object);
        } catch {
          throw wrong("an object");
        }
      }
      if (!isObject(object)) throw wrong("an object");
      return fields(object, schema, `${at}.`);
    }
    default:
      return value;
  }
}

function fields(args: Args, schema: Schema, prefix = ""): Args {
  const out: Args = {};
  for (const [name, value] of Object.entries(args)) {
    // "not given": only a missing argument has a default
    if (isMissing(value)) continue;
    const s = schema.properties?.[name];
    out[name] = s ? typed(value, s, `${prefix}${name}`) : value;
  }
  for (const name of schema.required ?? [])
    if (isMissing(out[name]))
      throw new NotValid(
        `\`${prefix}${name}\` is missing${schema.properties?.[name]?.type ? ` (${schema.properties[name].type})` : ""}`,
      );
  return out;
}

/** A name or a path longer than this is something else that ended up in the wrong place. */
const LONGEST_NAME = 4096;
const LONGEST = 20_000;
const IS_NAME =
  /(?:path|file|dir|folder|url|repo|connection|name|symbol|config|table|schema|source|column)$/i;
/** Text to be worked with: as long as it has to be. */
const IS_TEXT =
  /^(?:sql|code|text|contents?|patch|command|newText|new_string|old_string|changes|rule|body|data|findings)$/;

/**
 * What no tool can do anything with, said before it runs: a search for 200,000 characters keeps the
 * editor busy for minutes, and a zero byte ends every path and pattern where nobody expects it.
 */
function sensible(
  tool: Pick<Tool, "function" | "readonly">,
  args: Args,
  required: string[],
): void {
  for (const n of required)
    if (
      typeof args[n] === "string" &&
      !args[n].trim() &&
      (tool.readonly || IS_NAME.test(n)) &&
      !IS_TEXT.test(n)
    )
      throw new NotValid(`\`${n}\` is empty`);
  const look = (v: unknown, at: string) => {
    if (Array.isArray(v)) v.slice(0, 1000).forEach((x) => look(x, at));
    if (typeof v !== "string") return;
    if (v.includes("\0")) throw new NotValid(`\`${at}\` has a zero byte in it`);
    if (IS_TEXT.test(at)) return;
    const most = IS_NAME.test(at) ? LONGEST_NAME : LONGEST;
    if (v.length > most)
      throw new NotValid(
        `\`${at}\` has ${v.length} characters; more than ${most} are not taken`,
      );
  };
  for (const [n, v] of Object.entries(args)) look(v, n);
}

function renamed(tool: string, args: Args): Args {
  const names = NAMES[tool];
  if (!names) return args;
  const out = { ...args };
  for (const [name, others] of Object.entries(names)) {
    if (!isMissing(out[name])) continue;
    const other = others.find((o) => !(o in names) && !isMissing(out[o]));
    if (!other) continue;
    out[name] = out[other];
    delete out[other];
  }
  return out;
}

export interface CheckedArgs {
  args: Args;
  /** Sent, but nothing this tool knows: the result does not take them into account. */
  ignored: string[];
}

/**
 * The arguments as the tool takes them, or an error that says what is wrong with them. Arguments
 * the tool does not have are refused where something would run or change without them, and named
 * next to the result where the tool only looks.
 */
export function checkArgs(
  tool: Pick<Tool, "function" | "readonly" | "group" | "defaultToolPolicy">,
  given: unknown,
): CheckedArgs {
  const { name } = tool.function;
  const parameters: NonNullable<Tool["function"]["parameters"]> | undefined =
    tool.function.parameters;
  const fail = (what: string) => {
    const takes = Object.entries(
      (parameters?.properties ?? {}) as Record<string, Schema>,
    ).map(
      ([n, s]) =>
        `${n}${parameters?.required?.includes(n) ? "" : "?"}: ${s.enum ? s.enum.map((e) => `"${e}"`).join("|") : s.type}`,
    );
    return new ContinueError(
      ContinueErrorReason.InvalidArguments,
      `${what}. Nothing was run. ${name} takes {${takes.join(", ")}}.`,
    );
  };
  if (!isMissing(given) && !isObject(given))
    throw fail(`The arguments must be an object, not ${shown(given)}`);
  // the others have a server or a runtime of their own that checks them
  if (tool.group !== BUILT_IN_GROUP_NAME || !parameters)
    return { args: (given ?? {}) as Args, ignored: [] };

  // how an edit is written has its own checks, which say what to correct in the text
  if (EDIT_TOOLS.has(name)) {
    const args = normalizeEditArgs(name, given ?? {});
    for (const n of Object.keys(args)) if (isMissing(args[n])) delete args[n];
    const props = (parameters.properties ?? {}) as Record<string, Schema>;
    const unknown = unknownOf(name, args, props);
    if (unknown.length) throw fail(notKnown(name, unknown));
    try {
      for (const n of parameters.required ?? [])
        if (isMissing(args[n]) && !OWN_MESSAGE.has(n))
          throw new NotValid(`\`${n}\` is missing`);
      if ("filepath" in props && typeof args.filepath !== "string")
        throw new NotValid(
          `\`filepath\` must be text, not ${shown(args.filepath)}`,
        );
      sensible(tool, args, ["filepath"]);
      for (const [n, s] of Object.entries(props)) {
        if (isMissing(args[n]) || s.type === "array") continue;
        // contents of a JSON file that were read as JSON on the way
        if (
          n === "contents" &&
          typeof args[n] === "object" &&
          /\.json[c5]?$/i.test(args.filepath)
        )
          args[n] = `${JSON.stringify(args[n], null, 2)}\n`;
        else if (s.type === "string" && typeof args[n] !== "string")
          throw new NotValid(`\`${n}\` must be text, not ${shown(args[n])}`);
        else args[n] = typed(args[n], s, n);
      }
    } catch (e) {
      if (e instanceof NotValid) throw fail(e.message);
      throw e;
    }
    return { args, ignored: [] };
  }

  const args = chartArgs(name, renamed(name, (given ?? {}) as Args));
  let out: Args;
  try {
    out = fields(args, parameters as Schema);
    sensible(tool, out, parameters.required ?? []);
  } catch (e) {
    if (e instanceof NotValid) throw fail(e.message);
    throw e;
  }
  const unknown = unknownOf(name, out, parameters.properties ?? {});
  if (
    unknown.length &&
    !tool.readonly &&
    tool.defaultToolPolicy !== "allowedWithoutPermission"
  )
    throw fail(notKnown(name, unknown));
  for (const n of unknown) delete out[n];
  return { args: out, ignored: unknown };
}

const notKnown = (tool: string, names: string[]) =>
  `${tool} has no argument ${names.map((n) => `\`${n}\``).join(", ")}${
    tool === T.RunTerminalCommand &&
    names.some((n) => /cwd|dir|folder/i.test(n))
      ? " (for another folder, begin the command with `cd <folder> &&`)"
      : ""
  }`;

function unknownOf(tool: string, args: Args, known: object): string[] {
  const unknown: string[] = [];
  for (const n of Object.keys(args)) {
    if (n in known || INTERNAL[tool]?.includes(n)) continue;
    if (ONLY_WORDS.test(n)) delete args[n];
    else unknown.push(n);
  }
  return unknown;
}

/** The same without an error: what is not valid stays, for the check that reports it. */
export function settleArgs(
  tool: Parameters<typeof checkArgs>[0] | undefined,
  name: string,
  given: unknown,
): Args {
  if (tool?.group === BUILT_IN_GROUP_NAME) {
    try {
      const { args, ignored } = checkArgs(tool, given);
      return ignored.length
        ? {
            ...args,
            ...Object.fromEntries(ignored.map((n) => [n, (given as Args)[n]])),
          }
        : args;
    } catch {
      // reported when the call is checked
    }
  }
  const args = normalizeEditArgs(name, given);
  return isObject(args) ? args : {};
}

export const ignoredNote = (tool: string, ignored: string[]) =>
  `Note: ${notKnown(tool, ignored)}. The result above does not take ${ignored.length === 1 ? "it" : "them"} into account.`;
