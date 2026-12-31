/** Where the files of a project say how its database is reached. Each finds the fields and leaves their values as they are written. */
import { parse as parseYaml } from "yaml";

import {
  closing,
  entriesOf,
  lineOf,
  pieces,
  withoutComments,
} from "../project/text";
import { Expr, expression } from "./values";

export type Field =
  | "url"
  | "kind"
  | "host"
  | "port"
  | "database"
  | "user"
  | "password"
  | "ssl"
  | "file"
  | "caFile";
export interface Recipe {
  /** What of the file: "development", "default", or nothing. */
  part?: string;
  line?: number;
  fields: Partial<Record<Field, Expr>>;
  /** For a path that is not a whole one: of the file itself, or of the project. */
  from: "file" | "project";
  /** What it is of: "TypeORM", "docker-compose". */
  about: string;
  notes?: string[];
}

const lit = (value: unknown): Expr => ({ is: "text", value: String(value) });
const KEYS: Record<string, Field> = {
  url: "url",
  uri: "url",
  connectionstring: "url",
  connectionurl: "url",
  dsn: "url",
  databaseurl: "url",
  type: "kind",
  dialect: "kind",
  client: "kind",
  provider: "kind",
  adapter: "kind",
  engine: "kind",
  driver: "kind",
  host: "host",
  hostname: "host",
  server: "host",
  port: "port",
  database: "database",
  dbname: "database",
  db: "database",
  name: "database",
  user: "user",
  username: "user",
  login: "user",
  password: "password",
  pass: "password",
  ssl: "ssl",
  sslmode: "ssl",
  filename: "file",
  storage: "file",
  filepath: "file",
};

// ------------------------------------------------------------------ paths in code

/** `path.join(__dirname, "../data/x.db")`, `BASE_DIR / "db.sqlite3"`: the path, relative to the file. */
export function pathIn(s: string, text: string): string | undefined {
  const base = (name: string): string | undefined => {
    if (/^(__dirname|import\.meta\.dirname|dirname)$/.test(name)) return ".";
    if (/^process\.cwd\(\)$/.test(name)) return "/";
    const own =
      new RegExp(
        `\\b${name.replace(/[^\w]/g, "\\$&")}\\s*(?::[^=\\n]+)?=\\s*([^\\n]+)`,
      ).exec(text)?.[1] ?? name;
    if (/__file__/.test(own)) {
      const up = (own.match(/\.parent\b|dirname\(/g) ?? []).length;
      // the first one is the folder that the file is in
      return up > 0 ? "../".repeat(up - 1) || "." : undefined;
    }
    return /^(__dirname|process\.cwd\(\))/.test(own) && own !== name
      ? base(own.trim().replace(/;$/, ""))
      : undefined;
  };
  const join = (parts: string[]): string | undefined => {
    const out: string[] = [];
    for (const [i, p] of parts.entries()) {
      const e = expression(p);
      if (e.is === "text") out.push(e.value);
      else {
        const b = i === 0 ? base(p.trim()) : undefined;
        if (b === undefined) return undefined;
        out.push(b);
      }
    }
    const all = out.join("/").replace(/\/{2,}/g, "/");
    return all;
  };
  const t = s.trim().replace(/[;,]$/, "");
  const call = /^(?:[\w.]+\.)?(?:join|resolve|Path)\(([\s\S]*)\)$/.exec(t);
  if (call) return join(pieces(call[1]).map((p) => p.text));
  const wrapped = /^(?:str|String)\(([\s\S]*)\)$/.exec(t);
  if (wrapped) return pathIn(wrapped[1], text);
  if (/^[\w.()]+(\s*\/\s*["'][^"']+["'])+$/.test(t))
    return join(t.split(/\s*\/\s*(?=["'])/));
  return undefined;
}

// ------------------------------------------------------------------ code with objects

/** Objects in the text whose own keys say how to get to a database. */
export function objectRecipes(
  raw: string,
  about: string,
  python = false,
): Recipe[] {
  const text = withoutComments(raw, python ? "hash" : "slash");
  const out: Recipe[] = [];
  const open: {
    key: string;
    end: number;
    entries: Map<string, { text: string; at: number }>;
  }[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") {
      const end = skip(text, i, c);
      i = end;
      continue;
    }
    if (c !== "{") continue;
    while (open.length > 0 && open.at(-1)!.end < i) open.pop();
    const end = closing(text, i);
    if (end < 0) continue;
    const inner = text.slice(i, end + 1);
    const key =
      /["']?([\w.-]+)["']?\s*[:=]\s*(?:\w+\s*\(\s*)?$/.exec(
        text.slice(Math.max(0, i - 80), i),
      )?.[1] ?? "";
    if (inner.length > 60_000) continue;
    const entries = entriesOf({ text: inner, at: i });
    const parent = open.at(-1);
    const recipe = fromEntries(entries, parent?.entries, text);
    if (recipe) {
      const path = [...open.map((o) => o.key), key].filter(
        (k) =>
          k &&
          !/^(connection|default|databases|exports|options|dbCredentials|datasource|credentials|config)$/i.test(
            k,
          ),
      );
      out.push({
        ...recipe,
        about,
        line: lineOf(text, i),
        ...(path.length > 0 && { part: path.at(-1) }),
      });
      i = end;
      continue;
    }
    open.push({ key, end, entries });
  }
  return out;
}
function skip(text: string, at: number, q: string) {
  for (let i = at + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === q || (text[i] === "\n" && q !== "`")) return i;
  }
  return text.length;
}

function fromEntries(
  entries: Map<string, { text: string }>,
  parent: Map<string, { text: string }> | undefined,
  text: string,
): Omit<Recipe, "about"> | undefined {
  const fields: Partial<Record<Field, Expr>> = {};
  let from: Recipe["from"] = "project";
  for (const [k, v] of entries) {
    const f = KEYS[k.toLowerCase().replace(/[_-]/g, "")];
    if (!f || fields[f]) continue;
    if (f === "ssl" && v.text.startsWith("{")) {
      const e = entriesOf({ text: v.text, at: 0 });
      fields.ssl = lit(
        e.has("ca") || /true/.test(e.get("rejectUnauthorized")?.text ?? "")
          ? "verify-full"
          : "require",
      );
      continue;
    }
    if (/^[{[]/.test(v.text)) continue;
    let e = expression(v.text);
    if (e.is === "code" && (f === "database" || f === "file" || f === "url")) {
      const p = pathIn(v.text, text);
      if (p !== undefined) {
        e = lit(p);
        from = "file";
      }
    }
    fields[f] = e;
  }
  if (!fields.kind) {
    const up =
      parent &&
      [...parent].find(([k]) => /^(client|dialect|type|provider)$/i.test(k));
    if (up && !/^[{[]/.test(up[1].text)) fields.kind = expression(up[1].text);
  }
  const named = kindOf(
    fields.kind?.is === "text" ? fields.kind.value : undefined,
  );
  const login = [fields.user, fields.password].filter(Boolean).length;
  const enough =
    (fields.host && (fields.database || login > 0)) ||
    (fields.url && (named || urlLike(fields.url))) ||
    (fields.file &&
      (named?.kind === "sqlite" ||
        (fields.file.is === "text" && SQLITE_FILE.test(fields.file.value)))) ||
    (named?.kind === "sqlite" && fields.database) ||
    (named?.kind === "postgres" && fields.database && login > 0);
  return enough ? { fields, from } : undefined;
}
const SQLITE_FILE = /\.(db3?|sqlite3?|s3db)$/i;
const urlLike = (e: Expr) =>
  e.is === "text"
    ? /^[a-z+]+:/i.test(e.value)
    : e.is === "variable"
      ? /(URL|URI|DSN|CONNECTION)/.test(e.name)
      : e.is === "template"
        ? /^[a-z+]+:/i.test(e.value)
        : false;

export function kindOf(
  s: string | undefined,
): { kind?: "postgres" | "sqlite"; other?: string } | undefined {
  if (!s) return undefined;
  const t = s.toLowerCase();
  if (/postg|^pg|pgsql|psycopg|cockroach/.test(t)) return { kind: "postgres" };
  if (/sqlite|sqljs|^expo$/.test(t)) return { kind: "sqlite" };
  if (/mysql|maria/.test(t)) return { other: "MySQL" };
  if (/mssql|sqlserver/.test(t)) return { other: "SQL Server" };
  if (/mongo/.test(t)) return { other: "MongoDB" };
  if (/oracle/.test(t)) return { other: "Oracle" };
  return undefined;
}

/** `new Pool(process.env.X)`, `new Sequelize("postgres://…")`, `new Database("x.db")`, `create_engine(URL)`. */
export function callRecipes(raw: string, python = false): Recipe[] {
  const text = withoutComments(raw, python ? "hash" : "slash");
  const out: Recipe[] = [];
  const re = python
    ? /\b(create_engine|create_async_engine|sqlite3\.connect|psycopg2?\.connect|asyncpg\.connect|asyncpg\.create_pool|dj_database_url\.(?:config|parse))\s*\(/g
    : /\b(?:new\s+(Sequelize|Pool|Client|Database|DatabaseSync|sqlite3\.Database)|(postgres|knex|drizzle|neon))\s*(?:<[^()]*>)?\s*\(/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const open = re.lastIndex - 1;
    const close = closing(text, open);
    if (close < 0) continue;
    const args = pieces(text, open + 1, close);
    const name = m[1] ?? m[2];
    const line = lineOf(text, m.index);
    if (/dj_database_url/.test(name)) {
      const env =
        /env\s*=\s*["'](\w+)/.exec(text.slice(open, close))?.[1] ??
        "DATABASE_URL";
      const other = /default\s*=\s*([^\n]+?)\s*(?:,\s*\w+\s*=|$)/.exec(
        text.slice(open + 1, close),
      )?.[1];
      const d = other ? expression(other) : undefined;
      out.push({
        about: "Django",
        from: "project",
        line,
        fields: {
          url: {
            is: "variable",
            name: env,
            ...(d?.is === "text" && { or: d.value }),
          },
        },
      });
      continue;
    }
    const first = args[0]?.text;
    if (!first || first.startsWith("{")) continue;
    const sqlite = /Database|sqlite3/.test(name);
    let e = expression(variableOf(first, text));
    let from: Recipe["from"] = "project";
    if (e.is === "code") {
      const p =
        pathIn(first, text) ?? concatenated(variableOf(first, text), text);
      if (p !== undefined) {
        e = lit(p);
        from = "file";
      }
    }
    const about = python
      ? sqlite
        ? "sqlite3"
        : /engine/.test(name)
          ? "SQLAlchemy"
          : "Python"
      : name === "Sequelize"
        ? "Sequelize"
        : sqlite
          ? "SQLite"
          : name;
    if (e.is === "text" && !sqlite && !/^[a-z+0-9]+:/i.test(e.value)) continue;
    if (e.is === "code" && !sqlite && !/ur[il]|dsn|conn/i.test(first)) continue;
    if (sqlite && e.is === "text" && /^[a-z]+:\/\//i.test(e.value)) continue;
    out.push({
      about,
      from,
      line,
      fields: sqlite
        ? { kind: lit("sqlite"), file: e }
        : {
            url: e,
            ...(["Pool", "Client", "postgres"].includes(name) && {
              kind: lit("postgres"),
            }),
          },
    });
  }
  // a constant that everybody knows the name of
  for (const m of text.matchAll(
    /^[ \t]*(?:export\s+)?(?:const\s+|let\s+)?(?:app\.config\[["'])?(SQLALCHEMY_DATABASE_(?:URI|URL)|DATABASE_URL|DATABASE_URI)(?:["']\])?\s*(?::\s*\w+)?\s*=\s*([^\n]+)/gm,
  )) {
    let e = expression(m[2]);
    let from: Recipe["from"] = "project";
    if (e.is === "code") {
      const p = concatenated(m[2], text);
      if (p !== undefined) {
        e = lit(p);
        from = "file";
      }
    }
    if (
      !out.some(
        (r) =>
          r.fields.url && JSON.stringify(r.fields.url) === JSON.stringify(e),
      )
    )
      out.push({
        about: python ? "SQLAlchemy" : "the source",
        from,
        line: lineOf(text, m.index!),
        part: m[1],
        fields: { url: e },
      });
  }
  return out;
}
/** A name that stands for a text or a variable a few lines above. */
function variableOf(s: string, text: string): string {
  if (!/^[A-Za-z_]\w*$/.test(s)) return s;
  return (
    new RegExp(`(?:^|\\s)${s}\\s*(?::[^=\\n]+)?=\\s*([^\\n]+)`).exec(
      text,
    )?.[1] ?? s
  );
}
/** `"sqlite:///" + os.path.join(here, "app.db")` */
function concatenated(s: string, text: string): string | undefined {
  const m = /^["'](sqlite[\w+]*:\/\/\/)["']\s*\+\s*([\s\S]+)$/.exec(s.trim());
  const p = m && pathIn(m[2], text);
  if (p !== undefined && p !== null) return `${m![1]}${p}`;
  const f = /^f["'](sqlite[\w+]*:\/\/\/)\{(\w+)\}\/([^"'{}]+)["']$/.exec(
    s.trim(),
  );
  const q = f && pathIn(`${f[2]} / "${f[3]}"`, text);
  return q ? `${f![1]}${q}` : undefined;
}

// ------------------------------------------------------------------ Prisma

export function prismaRecipes(raw: string): Recipe[] {
  const text = withoutComments(raw, "slash");
  return [...text.matchAll(/\bdatasource\s+(\w+)\s*\{([^}]*)\}/g)].map((m) => {
    const url = /\burl\s*=\s*([^\n]+)/.exec(m[2])?.[1];
    const provider = /\bprovider\s*=\s*([^\n]+)/.exec(m[2])?.[1];
    return {
      about: "Prisma",
      from: "file" as const,
      line: lineOf(text, m.index!),
      fields: {
        ...(url
          ? { url: expression(url) }
          : { url: { is: "variable" as const, name: "DATABASE_URL" } }),
        ...(provider && { kind: expression(provider) }),
      },
      // newer versions have the address in prisma.config.ts
      ...(!url && {
        notes: [
          "the schema names no address; DATABASE_URL is what Prisma takes by habit",
        ],
      }),
    };
  });
}

// ------------------------------------------------------------------ data files

/** `${X:default}` of Spring, `<%= ENV["X"] %>` of Rails, `${X}` of docker compose. */
export function dataValue(
  v: unknown,
  style: "spring" | "erb" | "shell" | "plain",
): Expr {
  if (v === null || v === undefined || typeof v === "object")
    return { is: "code" };
  const s = String(v);
  if (style === "erb" && s.includes("<%")) {
    const m = /^<%=\s*([\s\S]*?)\s*%>$/.exec(s);
    return m ? expression(m[1]) : { is: "code" };
  }
  if (style === "spring" && s.includes("${"))
    return {
      is: "template",
      value: s.replace(/\$\{([\w.]+):([^}]*)\}/g, "${$1:-$2}"),
    };
  if (style === "shell" && s.includes("$"))
    return { is: "template", value: s.replace(/\$\$/g, "\\$") };
  return lit(s);
}

export function yamlRecipes(raw: string, file: string): Recipe[] {
  const base = file.split("/").at(-1)!;
  let docs: unknown;
  try {
    // ERB is no YAML in every place; a value of it is
    docs = parseYaml(
      raw.replace(
        /^(\s*[\w-]+:\s*)(<%=.*%>)\s*$/gm,
        (_, k: string, v: string) => `${k}${JSON.stringify(v)}`,
      ),
      { merge: true },
    );
  } catch {
    return [];
  }
  if (!docs || typeof docs !== "object") return [];
  const d = docs as Record<string, any>;
  if (/^(docker-)?compose[\w.-]*\.ya?ml$/i.test(base))
    return composeRecipes(d, raw);
  if (/^database[\w.-]*\.ya?ml$/i.test(base))
    return Object.entries(d).flatMap(([part, v]) => {
      if (
        !v ||
        typeof v !== "object" ||
        /^(default|defaults|common|shared)$/i.test(part)
      )
        return [];
      // several databases for one environment
      const all: [string, any][] =
        v.adapter || v.url || v.database
          ? [[part, v]]
          : Object.entries(v)
              .filter(([, x]) => x && typeof x === "object")
              .map(([k, x]) => [`${part}.${k}`, x]);
      return all.flatMap(
        ([name, x]) =>
          recipeOf(x, name, "Rails", "erb", lineOfKey(raw, part)) ?? [],
      );
    });
  const spring = d.spring?.datasource;
  if (spring && typeof spring === "object")
    return [
      springRecipe((k) => spring[k], lineOfKey(raw, "datasource")),
    ].filter((x): x is Recipe => !!x);
  return nested(d, "the configuration", "plain", raw);
}
const lineOfKey = (raw: string, key: string) => {
  const m = new RegExp(`^\\s*["']?${key}["']?\\s*:`, "m").exec(raw);
  return m ? lineOf(raw, m.index + m[0].search(/\S/)) : 1;
};

function recipeOf(
  o: Record<string, unknown>,
  part: string | undefined,
  about: string,
  style: Parameters<typeof dataValue>[1],
  line?: number,
): Recipe | undefined {
  const fields: Partial<Record<Field, Expr>> = {};
  for (const [k, v] of Object.entries(o)) {
    const f = KEYS[k.toLowerCase().replace(/[_-]/g, "")];
    if (f && !fields[f] && (typeof v !== "object" || v === null))
      fields[f] = dataValue(v, style);
    if (k === "use_env_variable" && typeof v === "string")
      fields.url = { is: "variable", name: v };
  }
  const named = kindOf(
    fields.kind?.is === "text" ? fields.kind.value : undefined,
  );
  if (!(
    fields.url ||
    (fields.host && (fields.database || fields.user)) ||
    (named && (fields.database || fields.file))
  ))
    return undefined;
  if (fields.url && !named && !urlLike(fields.url)) return undefined;
  return {
    ...(part && { part }),
    fields,
    from: "project",
    about,
    ...(line && { line }),
  };
}

/** Objects in JSON or YAML that have a host and a database, up to a few levels down. */
function nested(
  d: unknown,
  about: string,
  style: Parameters<typeof dataValue>[1],
  raw: string,
  path: string[] = [],
): Recipe[] {
  if (!d || typeof d !== "object" || path.length > 5) return [];
  if (Array.isArray(d))
    return d
      .slice(0, 20)
      .flatMap((x, i) =>
        nested(
          x,
          about,
          style,
          raw,
          d.length > 1 ? [...path, String(i + 1)] : path,
        ),
      );
  const o = d as Record<string, unknown>;
  const part =
    path
      .filter((p) => !/^(default|connection|database|db|databases)$/i.test(p))
      .join(".") || path.at(-1);
  const own = recipeOf(
    o,
    part,
    about,
    style,
    path.length > 0 ? lineOfKey(raw, path.at(-1)!) : 1,
  );
  return own
    ? [own]
    : Object.entries(o).flatMap(([k, v]) =>
        nested(v, about, style, raw, [...path, k]),
      );
}

export function jsonRecipes(raw: string, file: string): Recipe[] {
  let d: any;
  try {
    d = JSON.parse(withoutComments(raw, "slash").replace(/,(\s*[}\]])/g, "$1"));
  } catch {
    return [];
  }
  if (/(^|\/)appsettings[\w.-]*\.json$/i.test(file))
    return Object.entries(d?.ConnectionStrings ?? {}).flatMap(([k, v]) =>
      typeof v === "string"
        ? [
            {
              part: k,
              fields: { url: lit(v) },
              from: "project" as const,
              about: ".NET",
              line: lineOfKey(raw, k),
            },
          ]
        : [],
    );
  return nested(
    d,
    /ormconfig/.test(file) ? "TypeORM" : "the configuration",
    "plain",
    raw,
  );
}

function springRecipe(
  get: (k: string) => unknown,
  line: number,
  part?: string,
): Recipe | undefined {
  const url = get("url");
  if (url === undefined) return undefined;
  return {
    about: "Spring",
    from: "project",
    line,
    ...(part && { part }),
    fields: {
      url: dataValue(url, "spring"),
      ...(get("username") !== undefined && {
        user: dataValue(get("username"), "spring"),
      }),
      ...(get("password") !== undefined && {
        password: dataValue(get("password"), "spring"),
      }),
    },
  };
}
export function propertiesRecipes(raw: string): Recipe[] {
  const own = new Map(
    [...raw.matchAll(/^[ \t]*([\w.-]+)[ \t]*[=:][ \t]*(.*)$/gm)].map((m) => [
      m[1],
      { value: m[2].trim(), line: lineOf(raw, m.index!) },
    ]),
  );
  const url = own.get("spring.datasource.url");
  const r =
    url &&
    springRecipe((k) => own.get(`spring.datasource.${k}`)?.value, url.line);
  return r ? [r] : [];
}
export function iniRecipes(raw: string): Recipe[] {
  const m = /^[ \t]*sqlalchemy\.url[ \t]*=[ \t]*(.+)$/m.exec(raw);
  // the text that a new project gets
  return m && !/driver:\/\/user:pass@localhost\/dbname/.test(m[1])
    ? [
        {
          about: "Alembic",
          from: "file",
          line: lineOf(raw, m.index),
          fields: { url: lit(m[1].trim().replace(/%%/g, "%")) },
        },
      ]
    : [];
}

/** A server that compose starts here: from outside it is reached over the port that it opens. */
function composeRecipes(d: Record<string, any>, raw: string): Recipe[] {
  const out: Recipe[] = [];
  for (const [name, s] of Object.entries<any>(d.services ?? {})) {
    if (
      !/(^|\/)(postgres|postgis|timescale|pgvector|supabase\/postgres|bitnami\/postgresql)/i.test(
        String(s?.image ?? ""),
      )
    )
      continue;
    const env = new Map<string, unknown>(
      Array.isArray(s.environment)
        ? s.environment.map((e: string) => [
            String(e).split("=")[0],
            String(e).split("=").slice(1).join("="),
          ])
        : Object.entries(s.environment ?? {}),
    );
    const get = (...k: string[]) =>
      k.map((x) => env.get(x)).find((v) => v !== undefined && v !== null);
    const port = (s.ports ?? [])
      .map((p: any) =>
        typeof p === "object"
          ? String(p.target) === "5432"
            ? p.published
            : undefined
          : /^(?:[\d.]+:)?(\$\{[^}]+\}|\d+):5432(?:\/tcp)?$/.exec(
              String(p),
            )?.[1],
      )
      .find(Boolean);
    const user = get("POSTGRES_USER", "POSTGRESQL_USERNAME") ?? "postgres";
    out.push({
      part: name,
      about: "docker compose",
      from: "project",
      line: lineOfKey(raw, name),
      fields: {
        kind: lit("postgres"),
        ...(port
          ? { host: lit("localhost"), port: dataValue(port, "shell") }
          : { host: { is: "code" } }),
        user: dataValue(user, "shell"),
        database: dataValue(
          get("POSTGRES_DB", "POSTGRESQL_DATABASE") ?? user,
          "shell",
        ),
        ...(get("POSTGRES_PASSWORD", "POSTGRESQL_PASSWORD") !== undefined && {
          password: dataValue(
            get("POSTGRES_PASSWORD", "POSTGRESQL_PASSWORD"),
            "shell",
          ),
        }),
      },
      notes: port ? [] : ["the service opens no port for this computer"],
    });
  }
  return out;
}
