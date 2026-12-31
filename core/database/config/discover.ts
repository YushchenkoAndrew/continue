/**
 * The database configurations of a project: files are found, read as text and resolved here, in the
 * core. What leaves is `shown`, which is put together from fields that may be seen; `settings` has
 * the secrets and goes to nobody but the connection manager.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import type { IDE } from "../..";
import { countOf, hashWord, stem } from "../../tools/projectIndex/facts";
import {
  getProjectIndexes,
  ProjectIndex,
  toFileUri,
} from "../../tools/projectIndex/projectIndex";
import { leadsOutOfWorkspace, realOf } from "../../tools/policies/realPath";
import type { DatabaseProfile } from "../types";
import {
  callRecipes,
  Field,
  iniRecipes,
  jsonRecipes,
  kindOf,
  objectRecipes,
  prismaRecipes,
  propertiesRecipes,
  Recipe,
  yamlRecipes,
} from "./readers";
import type { ConfigStatus, Environment, FoundConfig, Resolved } from "./types";
import { isDatabaseUrl, Parsed, parsePairs, parseUrl, sslFrom } from "./url";
import {
  EnvFile,
  Expr,
  Got,
  Lookup,
  parseEnv,
  resolveVariable,
  valueOf,
} from "./values";

export interface Config {
  shown: FoundConfig;
  /** Only when it can be connected to. */
  settings?: Resolved;
  /** Addresses of the files it depends on, those that are not there yet as well. */
  files: string[];
}

const MAX_BYTES = 256 * 1024;
const MAX_CODE = 200;
const ENV_NAME =
  /^(\.env(\.[\w-]+)*|[\w-]+\.env|env\.(local|dev\w*|test\w*|prod\w*|stag\w*))$/i;
const TEMPLATE =
  /(^|[._-])(example|sample|template|tmpl|dist)([._-]|$)|^\.env\.(defaults?|schema)$/i;
const PLACES = [
  "config",
  "env",
  "envs",
  ".env.d",
  "docker",
  ".docker",
  "deploy",
  "prisma",
  "db",
  "database",
];
const TEST_CODE =
  /(^|\/)(tests?|__tests__|spec|e2e|fixtures?|__mocks__|node_modules)\/|\.(test|spec|e2e-spec)\.\w+$/i;
const EXAMPLE = "It is an example, not a configuration in use.";
const LOCAL =
  /^(localhost|127\.\d+\.\d+\.\d+|::1|0\.0\.0\.0|host\.docker\.internal|\/.*)$/i;

/** Never anything but these, whoever the text is from. */
const HOST = /^[\w.:-]{1,253}$|^\/[\w./:-]{1,200}$/;
const DATABASE = /^[\w][\w .$-]{0,62}$/;
const USER = /^[\w][\w .$@\\-]{0,62}$/;

// ------------------------------------------------------------------ files

class Files {
  readonly blocked: { file: string; why: string }[] = [];
  private known = new Map<string, Promise<string | undefined>>();
  constructor(
    readonly ide: IDE,
    readonly index: ProjectIndex,
  ) {}
  uri = (rel: string) => toFileUri(this.index, rel);
  read(rel: string): Promise<string | undefined> {
    let p = this.known.get(rel);
    if (!p) this.known.set(rel, (p = this.load(rel)));
    return p;
  }
  private async load(rel: string) {
    const uri = this.uri(rel);
    if (await leadsOutOfWorkspace(uri, this.ide)) {
      this.blocked.push({
        file: rel,
        why: "it is a link to a file outside of the workspace, which is not read",
      });
      return undefined;
    }
    try {
      const size = (await this.ide.getFileStats([uri]))[uri]?.size ?? 0;
      if (size > MAX_BYTES) {
        this.blocked.push({
          file: rel,
          why: "it is too large for a configuration",
        });
        return undefined;
      }
      return await this.ide.readFile(uri);
    } catch {
      this.blocked.push({ file: rel, why: "it cannot be read" });
      return undefined;
    }
  }
  async list(dir: string): Promise<string[]> {
    try {
      const uri = dir ? this.uri(dir) : this.index.rootUri;
      return (await this.ide.listDir(uri)).map(([name]) => name);
    } catch {
      return [];
    }
  }
}
const dirOf = (f: string) =>
  f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "";
const under = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

// ------------------------------------------------------------------ variables

/** `.env.test.local` before `.env.test` before `.env`; an example stands alone. */
function layersOf(name: string, all: string[]): string[] {
  if (TEMPLATE.test(name) || !name.startsWith(".env")) return [name];
  const parts = name.slice(4).split(".").filter(Boolean);
  const out = [name];
  for (let n = parts.length - 1; n >= 0; n--)
    out.push([".env", ...parts.slice(0, n)].join("."));
  return [...new Set(out)].filter((f) => all.includes(f));
}

const URL_VARIABLE =
  /(^|_)(DATABASE|DB|POSTGRES(QL)?|PG|SQLITE|DIRECT|SQLALCHEMY)_?(DATABASE_)?(URL|URI|DSN|CONNECTION_STRING|CONNECTION_URL)(_\w+)?$/;
const PATH_VARIABLE =
  /(^|_)(DATABASE|DB|SQLITE)_?(PATH|FILE|FILENAME|STORAGE|FILE_PATH)$/;
const PART =
  /^((?:\w+_)?(?:DB|DATABASE|PG|POSTGRES|POSTGRESQL|TYPEORM|SQL)_?(?:(?:TEST|DEV|PROD|MAIN|PRIMARY|DEFAULT)_)?)(HOST|HOSTNAME|SERVER|PORT|NAME|DATABASE|DBNAME|DB|USER|USERNAME|USER_NAME|PASSWORD|PASS|PWD|SSL|SSLMODE|SSL_MODE|USE_SSL|TYPE|DIALECT|CONNECTION|DRIVER|CLIENT|ENGINE)$/;
const FIELD: Record<string, Field> = {
  HOST: "host",
  HOSTNAME: "host",
  SERVER: "host",
  PORT: "port",
  NAME: "database",
  DATABASE: "database",
  DBNAME: "database",
  DB: "database",
  USER: "user",
  USERNAME: "user",
  USER_NAME: "user",
  PASSWORD: "password",
  PASS: "password",
  PWD: "password",
  SSL: "ssl",
  SSLMODE: "ssl",
  SSL_MODE: "ssl",
  USE_SSL: "ssl",
  TYPE: "kind",
  DIALECT: "kind",
  CONNECTION: "kind",
  DRIVER: "kind",
  CLIENT: "kind",
  ENGINE: "kind",
};

/** What the names of variables alone say. */
function byConvention(env: EnvFile): Recipe[] {
  const out: Recipe[] = [];
  const groups = new Map<string, Partial<Record<Field, Expr>>>();
  for (const [name, v] of env) {
    const variable: Expr = { is: "variable", name };
    if (URL_VARIABLE.test(name))
      out.push({
        part: name,
        fields: { url: variable },
        from: "project",
        about: "",
        line: v.line,
      });
    else if (PATH_VARIABLE.test(name))
      out.push({
        part: name,
        fields: { file: variable, kind: { is: "text", value: "sqlite" } },
        from: "project",
        about: "",
        line: v.line,
      });
    else {
      const m = PART.exec(name);
      if (!m) continue;
      const g = groups.get(m[1]) ?? {};
      const f = FIELD[m[2]];
      // DB_NAME before DB_DATABASE, whichever stands first
      g[f] ??= variable;
      groups.set(m[1], g);
    }
  }
  for (const [prefix, fields] of groups) {
    // a name and a port alone can be of anything
    if (!fields.host && !fields.database) continue;
    if (!fields.kind && /PG|POSTGRES/.test(prefix))
      fields.kind = { is: "text", value: "postgres" };
    out.push({ part: `${prefix}*`, fields, from: "project", about: "" });
  }
  return out;
}

const variablesOf = (r: Recipe) =>
  Object.values(r.fields).flatMap((e) =>
    e.is === "variable"
      ? [e.name]
      : e.is === "template"
        ? [...e.value.matchAll(/\$\{([\w.]+)/g)].map((m) => m[1])
        : [],
  );

// ------------------------------------------------------------------ environments

const SAYS: [RegExp, Environment][] = [
  [/(^|[^a-z])(prod|production|live)([^a-z]|$)/i, "Production"],
  [/(^|[^a-z])(stag|staging|stage|uat|preprod|qa)([^a-z]|$)/i, "Staging"],
  [/(^|[^a-z])(test|testing|tests|ci|e2e)([^a-z]|$)/i, "Testing"],
  [/(^|[^a-z])(dev|develop|development|local)([^a-z]|$)/i, "Development"],
];
const saidBy = (s: string | undefined) =>
  s ? SAYS.find(([re]) => re.test(s))?.[1] : undefined;
const MODES = [
  "NODE_ENV",
  "APP_ENV",
  "RAILS_ENV",
  "RACK_ENV",
  "DJANGO_ENV",
  "FLASK_ENV",
  "ENVIRONMENT",
  "ENV",
  "STAGE",
  "SPRING_PROFILES_ACTIVE",
  "ASPNETCORE_ENVIRONMENT",
];

function environmentOf(
  file: string,
  part: string | undefined,
  look: (name: string) => string | undefined,
  s: Partial<Resolved>,
): Pick<FoundConfig, "environment" | "evidence"> {
  const strong: [Environment, string][] = [];
  const weak: [Environment, string][] = [];
  const base = file.split("/").at(-1)!.replace(TEMPLATE, "");
  const byFile = saidBy(base);
  if (byFile)
    strong.push([byFile, `the file is called ${file.split("/").at(-1)}`]);
  const byPart = saidBy(part?.replace(/_/g, " "));
  if (byPart) strong.push([byPart, `it stands under ${part}`]);
  for (const m of MODES) {
    const e = saidBy(look(m));
    if (e) strong.push([e, `${m} in the same file says ${e.toLowerCase()}`]);
  }
  const named = saidBy(s.database?.replace(/_/g, " ")) ?? saidBy(s.host);
  if (named)
    weak.push([
      named,
      `the name of the ${saidBy(s.database?.replace(/_/g, " ")) ? "database" : "host"} sounds like it, which is a weak sign`,
    ]);
  if (s.host && LOCAL.test(s.host))
    weak.push(["Development", "the server is on this computer"]);
  const all = [...strong, ...weak];
  const evidence = [...new Set(all.map(([e, why]) => `${e}: ${why}`))];
  // whatever else speaks for something harmless
  if (all.some(([e]) => e === "Production"))
    return { environment: "Production", evidence };
  const first = strong[0] ?? weak[0];
  return first
    ? { environment: first[0], evidence }
    : { environment: "Unknown", evidence: ["nothing says which one it is"] };
}

// ------------------------------------------------------------------ one configuration

const PLACEHOLDER =
  /^(<[^>]*>|\[[^\]]*\]|\{\{.*\}\}|x{3,}|\*{3,}|\.{3,}|your[ _-].*|.*(replace|change)[ _-]?(me|this|it).*|randompassword|todo)$/i;

interface Where {
  files: Files;
  /** Name of the workspace folder, where there are several. */
  prefix: string;
  /** Folders that a path can be relative to, the likeliest first. */
  bases: string[];
  hasPg: boolean;
  hasSqlite: boolean;
}

async function resolve(
  r: Recipe,
  look: Lookup,
  own: (n: string) => string | undefined,
  o: Where & { name: string; file: string; sources: string[] },
): Promise<Config> {
  const got = new Map<Field, Got & { code?: true }>();
  for (const f of Object.keys(r.fields) as Field[])
    got.set(f, valueOf(r.fields[f], look));
  const val = (f: Field) => got.get(f)?.value;
  const all = [...got.values()];
  const missing = [...new Set(all.flatMap((g) => g.missing))];
  const notes = [...(r.notes ?? [])];
  const shown: FoundConfig = {
    name: o.name,
    status: "COMPLETE",
    environment: "Unknown",
    evidence: [],
    sources: [...new Set([...o.sources, ...all.flatMap((g) => g.from)])],
    variables: [...new Set(all.flatMap((g) => g.used))],
    missing,
    notes,
  };
  const files = [
    ...new Set([o.file, ...shown.sources.map((s) => s.replace(/:\d+$/, ""))]),
  ]
    .filter((f) => f !== EDITOR)
    .map((f) => o.files.uri(f));
  const end = (
    status: ConfigStatus,
    why?: string,
    settings?: Resolved,
  ): Config => {
    shown.status = status;
    if (why) notes.unshift(why);
    return { shown, files, ...(settings && { settings }) };
  };
  const template = TEMPLATE.test(o.file.split("/").at(-1)!);
  const named = kindOf(val("kind"));
  const finish = (): Pick<FoundConfig, "environment" | "evidence"> =>
    environmentOf(o.file, r.part, own, s);
  let s: Partial<Resolved> = {};

  // ---- what the text says
  const url = val("url");
  if (url) {
    const p: Parsed = isDatabaseUrl(url)
      ? parseUrl(url)
      : /=/.test(url)
        ? parsePairs(url)
        : named?.kind === "sqlite"
          ? { ok: { kind: "sqlite", file: url }, notes: [] }
          : parseUrl(url);
    Object.assign(shown, finish());
    if ("other" in p) {
      shown.other = p.other;
      return end(
        "UNSUPPORTED",
        `It is ${p.other}; only PostgreSQL and SQLite are supported.`,
      );
    }
    if ("problem" in p)
      return template
        ? end("TEMPLATE", EXAMPLE)
        : end("INVALID", `The address cannot be used: ${p.problem}.`);
    s = { ...p.ok };
    notes.push(...p.notes);
    // Spring has the login next to the address
    if (!s.user && val("user")) s.user = val("user");
    if (!s.password && val("password")) s.password = val("password");
    if (!s.ssl && s.kind === "postgres") s.ssl = sslFrom(val("ssl"));
  } else if (named?.other) {
    shown.other = named.other;
    Object.assign(shown, finish());
    return end(
      "UNSUPPORTED",
      `It is ${named.other}; only PostgreSQL and SQLite are supported.`,
    );
  } else {
    const port = val("port");
    if (
      port !== undefined &&
      !(/^\d{1,5}$/.test(port) && +port > 0 && +port < 65536)
    ) {
      Object.assign(shown, finish());
      return template
        ? end("TEMPLATE", EXAMPLE)
        : end("INVALID", "The port is not a number from 1 to 65535.");
    }
    const kind =
      named?.kind ??
      (got.has("file")
        ? "sqlite"
        : port === "3306"
          ? undefined
          : port === "5432" || o.hasPg
            ? "postgres"
            : undefined);
    if (!kind) {
      Object.assign(shown, finish());
      return end(
        got.get("kind")?.code || port === "3306" ? "UNSUPPORTED" : "INCOMPLETE",
        "Nothing says which kind of database it is.",
      );
    }
    if (!named && !got.has("file"))
      notes.push(
        `PostgreSQL is not named; ${port === "5432" ? "the port 5432" : "a package for it among the dependencies"} speaks for it`,
      );
    if (kind === "sqlite") s = { kind, file: val("file") ?? val("database") };
    else {
      s = {
        kind,
        host: val("host"),
        database: val("database"),
        user: val("user"),
        password: val("password"),
        ssl: sslFrom(val("ssl")),
      };
      if (port !== undefined) s.port = Number(port);
    }
  }
  shown.kind = s.kind;
  const code = (Object.keys(r.fields) as Field[]).filter(
    (f) => got.get(f)?.code,
  );
  if (
    code.length > 0 &&
    (code.includes("url") ||
      code.includes("file") ||
      code.some(
        (f) =>
          ["host", "database", "user", "password"].includes(f) &&
          !s[f as "host"],
      ))
  ) {
    Object.assign(shown, finish());
    return end(
      "UNSUPPORTED",
      `${code.join(", ")} ${code.length === 1 ? "comes" : "come"} from code, which is not run for this. The user can enter the connection in Settings → Databases.`,
    );
  }

  // ---- SQLite
  if (s.kind === "sqlite") {
    Object.assign(shown, finish());
    if (!s.file)
      return end(
        template ? "TEMPLATE" : "INCOMPLETE",
        `The path of the file is missing${missing.length > 0 ? `: ${missing.join(", ")}` : ""}.`,
      );
    if (/[\0\n]/.test(s.file))
      return end("INVALID", "The path of the file cannot be used.");
    if (/^~/.test(s.file))
      return end(
        "UNSUPPORTED",
        "The path begins with ~, which only a shell resolves.",
      );
    const root = o.files.index.rootUri;
    if (!/^file:/i.test(root))
      return end("UNSUPPORTED", "The workspace is not on this computer.");
    const rootDir = fileURLToPath(root);
    const bases =
      path.isAbsolute(s.file) &&
      !(s.file.startsWith("/") && r.from === "file" && !fs.existsSync(s.file))
        ? [""]
        : o.bases;
    const places = [
      ...new Set(
        bases.map((b) =>
          b === "" && path.isAbsolute(s.file!)
            ? s.file!
            : path.resolve(
                rootDir,
                b,
                s.file!.replace(/^\/+/, (x) =>
                  path.isAbsolute(s.file!) ? "" : x,
                ),
              ),
        ),
      ),
    ];
    const there = places.filter(
      (p) => fs.existsSync(p) && fs.statSync(p).isFile(),
    );
    const file = there[0] ?? places[0];
    if (there.length > 1)
      notes.push(
        `there is a file of this name in ${there.length} places; the one next to the configuration is taken`,
      );
    const real = realOf(file) ?? file;
    const rootReal = realOf(rootDir) ?? rootDir;
    const inside = real === rootReal || real.startsWith(rootReal + path.sep);
    shown.file = inside
      ? path.relative(rootReal, real).split(path.sep).join("/")
      : real;
    if (!inside) {
      shown.outside = true;
      notes.push("the file is outside of the workspace");
    }
    if (template) return end("TEMPLATE", EXAMPLE);
    if (there.length === 0)
      return end(
        "INVALID",
        "The file does not exist. It is not created by this: start the application or its migrations first.",
      );
    return end("COMPLETE", undefined, { kind: "sqlite", file: real });
  }

  // ---- PostgreSQL
  const unusual = [
    !!s.host && !HOST.test(s.host) && "host",
    !!s.database && !DATABASE.test(s.database) && "database",
    !!s.user && !USER.test(s.user) && "user",
  ].filter(Boolean);
  const place = [s.host, s.database, s.user, s.password].some(
    (v) => v !== undefined && PLACEHOLDER.test(v),
  );
  if (unusual.length > 0 && !place) {
    // it can be a part of the password that ended up in the wrong field
    s = { kind: s.kind };
    Object.assign(shown, finish());
    return end(
      template ? "TEMPLATE" : "INVALID",
      `${unusual.join(" and ")} cannot be read as one; the value is not shown.`,
    );
  }
  if (!place) {
    if (s.host) shown.host = s.host;
    if (s.host) shown.port = s.port ?? 5432;
    if (s.database) shown.database = s.database;
    if (s.user) shown.user = s.user;
  }
  shown.hasPassword = !!s.password;
  const local = !!s.host && LOCAL.test(s.host);
  const ssl = s.ssl ?? "off";
  shown.ssl = ssl;
  Object.assign(shown, finish());
  if (s.ssl === undefined && s.host && !local)
    notes.push(
      "nothing is said about encryption, and the server is not on this computer: the connection would not be encrypted",
    );
  if (template || place)
    return end(
      "TEMPLATE",
      place && !template ? "Its values are placeholders." : EXAMPLE,
    );
  const empty =
    r.fields.password?.is === "variable" &&
    look(r.fields.password.name)?.value === "";
  const needs = [
    !s.host && "host",
    !s.database && "database",
    !s.user && "user",
    !s.password && !(local && (url || empty)) && "password",
  ].filter(Boolean);
  if (needs.length > 0)
    return end(
      "INCOMPLETE",
      `Missing: ${needs.join(", ")}${missing.length > 0 ? ` (${missing.join(", ")} ${missing.length === 1 ? "has" : "have"} no value)` : ""}.`,
    );
  if (!s.password)
    notes.push(
      "there is no password; it works only if the server asks for none",
    );
  return end("COMPLETE", undefined, {
    ...s,
    ssl,
    port: s.port ?? 5432,
  } as Resolved);
}

// ------------------------------------------------------------------ all of them

const EDITOR = "the environment of the editor";
const CODE_WORDS = [
  "typeorm",
  "sequelize",
  "knex",
  "drizzle",
  "datasource",
  "sqlite",
  "sqlite3",
  "postgres",
  "postgresql",
  "pg",
  "sqlalchemy",
  "databases",
  "prisma",
].map((w) => hashWord(stem(w)));
const REACH_WORDS = [
  "host",
  "url",
  "uri",
  "password",
  "connection",
  "string",
  "database",
  "databases",
  "filename",
  "engine",
  "db",
].map((w) => hashWord(stem(w)));

const identity = (s: Resolved) =>
  JSON.stringify(
    s.kind === "sqlite"
      ? [s.file]
      : [
          s.host?.toLowerCase().replace(/^127\.0\.0\.1$/, "localhost"),
          s.port ?? 5432,
          s.database,
          s.user,
        ],
  );
/** Of everything, the password as well: whether it is still what the user has said yes to. */
export const wholeIdentity = (s: Resolved) =>
  JSON.stringify([
    s.kind,
    s.host,
    s.port,
    s.database,
    s.user,
    s.password,
    s.ssl,
    s.caFile,
    s.file,
  ]);

export async function discover(
  ide: IDE,
  o: {
    environment?: (name: string) => string | undefined;
    saved?: DatabaseProfile[];
  } = {},
): Promise<{ all: Config[]; looked: string[]; notes: string[] }> {
  const environment = o.environment ?? ((n: string) => process.env[n]);
  const indexes = await getProjectIndexes(ide);
  const all: Config[] = [];
  const looked: string[] = [];
  const notes: string[] = [];
  for (const index of indexes) {
    const prefix =
      indexes.length > 1
        ? `${decodeURIComponent(index.rootUri.replace(/\/$/, "").split("/").pop() ?? "")}/`
        : "";
    const r = await ofFolder(new Files(ide, index), prefix, environment);
    all.push(...r.all);
    looked.push(...r.looked.map((f) => prefix + f));
    notes.push(...r.notes);
  }
  // one database that several files name is one
  const by = new Map<string, Config>();
  const out: Config[] = [];
  for (const c of all) {
    const key =
      c.settings &&
      `${c.shown.status} ${identity(c.settings)} ${c.settings.password ?? ""}`;
    const same = key ? by.get(key) : undefined;
    if (same) {
      same.shown.sources = [
        ...new Set([...same.shown.sources, ...c.shown.sources]),
      ];
      same.shown.variables = [
        ...new Set([...same.shown.variables, ...c.shown.variables]),
      ];
      same.files = [...new Set([...same.files, ...c.files])];
      if (
        same.shown.environment === "Unknown" ||
        (same.shown.environment === "Development" &&
          c.shown.environment === "Production")
      )
        Object.assign(same.shown, { environment: c.shown.environment });
      same.shown.evidence = [
        ...new Set([...same.shown.evidence, ...c.shown.evidence]),
      ].filter((e, _i, l) => l.length === 1 || !/^nothing says/.test(e));
      continue;
    }
    if (key) by.set(key, c);
    out.push(c);
  }
  for (const c of out) {
    const p =
      c.settings &&
      o.saved?.find(
        (x) =>
          x.kind === c.settings!.kind &&
          identity(x as Resolved) === identity(c.settings!),
      );
    if (p) c.shown.saved = p.name;
  }
  const RANK: ConfigStatus[] = [
    "COMPLETE",
    "INCOMPLETE",
    "INVALID",
    "UNSUPPORTED",
    "BLOCKED",
    "TEMPLATE",
  ];
  out.sort(
    (a, b) => RANK.indexOf(a.shown.status) - RANK.indexOf(b.shown.status),
  );
  // names are how one is chosen
  const names = new Map<string, number>();
  for (const c of out) {
    const n = (names.get(c.shown.name) ?? 0) + 1;
    names.set(c.shown.name, n);
    if (n > 1) c.shown.name += `#${n}`;
  }
  return { all: out, looked, notes };
}

async function ofFolder(
  files: Files,
  prefix: string,
  environment: (n: string) => string | undefined,
): Promise<{ all: Config[]; looked: string[]; notes: string[] }> {
  const { index } = files;
  const looked: string[] = [];
  const notes: string[] = [];
  const known = new Set(index.files);
  const dirs = [
    ...new Set([
      "",
      ...index.manifests.map(dirOf),
      ...index.files.filter((f) => f.endsWith(".prisma")).map(dirOf),
    ]),
  ].slice(0, 60);
  const listed = new Map<string, string[]>();
  for (const d of dirs) listed.set(d, await files.list(d));
  for (const d of dirs)
    for (const p of PLACES)
      if (listed.get(d)!.includes(p)) {
        const at = under(d, p);
        if (!listed.has(at)) listed.set(at, await files.list(at));
      }
  // files that Git ignores are not in the index, and just those are the ones in use
  for (const [d, names] of listed)
    for (const n of names)
      if (
        /^(ormconfig\.\w+|database[\w.-]*\.ya?ml|appsettings[\w.-]*\.json|config\.json|(docker-)?compose[\w.-]*\.ya?ml|application[\w.-]*\.(ya?ml|properties)|alembic\.ini|settings\.py|local_settings\.py)$/i.test(
          n,
        )
      )
        known.add(under(d, n));

  const manifest = (
    await Promise.all(index.manifests.slice(0, 40).map((m) => files.read(m)))
  ).join("\n");
  const where = {
    files,
    prefix,
    hasPg:
      /["'\s](pg|postgres|psycopg2?(-binary)?|asyncpg|pgx|npgsql|org\.postgresql)["'\s:=><[]|lib\/pq|Npgsql|ext-pgsql/i.test(
        manifest,
      ),
    hasSqlite: /sqlite/i.test(manifest),
  };

  // ---- env files
  const env = new Map<string, Map<string, EnvFile>>();
  for (const [d, names] of listed)
    for (const n of names.sort()) {
      if (n === ".envrc")
        notes.push(
          `${prefix}${under(d, n)} is a script of the shell and is not run or read.`,
        );
      if (!ENV_NAME.test(n) || n === ".envrc") continue;
      const rel = under(d, n);
      const text = await files.read(rel);
      looked.push(rel);
      if (text === undefined) continue;
      if (!env.has(d)) env.set(d, new Map());
      const node =
        listed.get(d)!.includes("package.json") ||
        (listed.get("") ?? []).includes("package.json");
      env.get(d)!.set(n, parseEnv(text, node));
    }

  // ---- what the project reads them with
  const recipes: (Recipe & { file: string })[] = [];
  const add = (file: string, r: Recipe[]) => {
    looked.push(file);
    recipes.push(...r.map((x) => ({ ...x, file })));
  };
  let code = 0;
  for (const f of [...known].sort()) {
    if (TEST_CODE.test(f)) continue;
    const base = f.split("/").at(-1)!;
    const ext = base.slice(base.lastIndexOf(".") + 1).toLowerCase();
    const text = () => files.read(f);
    if (ext === "prisma") add(f, prismaRecipes((await text()) ?? ""));
    else if (/^(ya?ml)$/.test(ext)) {
      if (
        /^(database|(docker-)?compose|application)[\w.-]*\.ya?ml$/i.test(
          base,
        ) ||
        /(^|\/)config\/[\w.-]+\.ya?ml$/.test(f)
      )
        add(f, yamlRecipes((await text()) ?? "", f));
    } else if (/^application[\w.-]*\.properties$/i.test(base))
      add(f, propertiesRecipes((await text()) ?? ""));
    else if (base === "alembic.ini") add(f, iniRecipes((await text()) ?? ""));
    else if (ext === "json") {
      if (
        /^(ormconfig|appsettings[\w.-]*|config|database|db|knexfile)\.json$/i.test(
          base,
        ) ||
        /(^|\/)config\/[\w.-]+\.json$/.test(f)
      )
        add(f, jsonRecipes((await text()) ?? "", f));
    } else if (/^([cm]?[jt]s|tsx|py)$/.test(ext)) {
      const words = index.facts.get(f)?.words;
      const has = (l: number[]) =>
        !!words && l.some((w) => countOf(words, w) > 0);
      if (
        !/settings|ormconfig|knexfile|drizzle\.config/.test(base) &&
        !(has(CODE_WORDS) && has(REACH_WORDS))
      )
        continue;
      if (++code > MAX_CODE) continue;
      const t = (await text()) ?? "";
      const py = ext === "py";
      const about = /typeorm/i.test(t)
        ? "TypeORM"
        : /drizzle/i.test(t)
          ? "Drizzle"
          : /knex/i.test(t)
            ? "Knex"
            : /sequelize/i.test(t)
              ? "Sequelize"
              : /DATABASES\s*=/.test(t)
                ? "Django"
                : /sqlalchemy/i.test(t)
                  ? "SQLAlchemy"
                  : "the source";
      const found = [...objectRecipes(t, about, py), ...callRecipes(t, py)];
      if (found.length > 0) add(f, found);
    }
  }
  if (code > MAX_CODE)
    notes.push(
      `${code} source files could have a configuration; ${MAX_CODE} were read.`,
    );

  // ---- each of them with the values of each environment
  const all: Config[] = [];
  /** Names of variables that a configuration was made of, for each env file. */
  const covered = new Map<string, Set<string>>();
  const lookIn = (
    dir: string,
    name: string | undefined,
    also: boolean,
  ): Lookup => {
    const layers = name ? layersOf(name, [...env.get(dir)!.keys()]) : [];
    return (v) => {
      for (const l of layers) {
        const x = env.get(dir)!.get(l)!.get(v);
        if (x)
          return {
            value: x.value,
            literal: x.literal,
            from: `${under(dir, l)}:${x.line}`,
          };
      }
      const e = also ? environment(v) : undefined;
      return e === undefined
        ? undefined
        : { value: e, literal: true, from: EDITOR };
    };
  };
  /** From the folder of the file up to the root. */
  const nearest = (f: string) => {
    for (let d = dirOf(f); ; d = dirOf(d)) {
      if (env.has(d)) return d;
      if (!d) return env.has("") ? "" : undefined;
    }
  };
  for (const r of recipes) {
    const names = variablesOf(r);
    const at = `${r.file}${r.line ? `:${r.line}` : ""}`;
    const bases = [
      ...new Set(
        r.from === "file"
          ? [dirOf(r.file), ""]
          : [projectOf(r.file, index.manifests), dirOf(r.file), ""],
      ),
    ];
    const dir = nearest(r.file);
    const own = `${prefix}${r.file}${r.part ? `:${r.part}` : ""}`;
    const sets =
      names.length > 0 && dir !== undefined
        ? [...env.get(dir)!.keys()].filter((n) =>
            names.some((v) => env.get(dir)!.get(n)!.has(v)),
          )
        : [];
    if (sets.length === 0) {
      all.push(
        await resolve(r, lookIn("", undefined, true), () => undefined, {
          ...where,
          bases,
          name: own,
          file: r.file,
          sources: [at],
        }),
      );
      continue;
    }
    for (const n of sets) {
      const rel = under(dir!, n);
      const cover = covered.get(rel) ?? new Set();
      covered.set(rel, cover);
      const used = names.filter((v) => env.get(dir!)!.get(n)!.has(v));
      const first =
        r.fields.url && used.length === 1
          ? used[0]
          : (PART.exec(used[0])?.[1] ?? used[0]) +
            (PART.test(used[0]) ? "*" : "");
      names.forEach((v) => cover.add(v));
      all.push(
        await resolve(
          { ...r, part: r.part && saidBy(r.part) ? r.part : undefined },
          lookIn(dir!, n, !TEMPLATE.test(n)),
          (v) => env.get(dir!)!.get(n)!.get(v)?.value,
          {
            ...where,
            bases,
            name: `${prefix}${rel}:${first}`,
            file: rel,
            sources: [at],
          },
        ),
      );
    }
  }
  for (const [dir, set] of env)
    for (const [n, vars] of set) {
      const rel = under(dir, n);
      const cover = covered.get(rel) ?? new Set();
      // what it does not say itself comes from the file below it
      const whole: EnvFile = new Map(
        layersOf(n, [...set.keys()])
          .reverse()
          .flatMap((l) => [...set.get(l)!]),
      );
      for (const r of byConvention(whole)) {
        const names = variablesOf(r);
        if (names.some((v) => cover.has(v)) || !names.some((v) => vars.has(v)))
          continue;
        // an address of something else has such a name as well
        if (r.fields.url) {
          const v = resolveVariable(names[0], lookIn(dir, n, false));
          if (
            v.value === undefined
              ? v.missing.length === 0
              : !isDatabaseUrl(v.value) &&
                (/^https?:/i.test(v.value) || (!v.value && !!r.fields.url))
          )
            continue;
        }
        const { part, ...rest } = r;
        all.push(
          await resolve(
            { ...rest, ...(saidBy(part?.replace(/_/g, " ")) && { part }) },
            lookIn(dir, n, false),
            (v) => vars.get(v)?.value,
            {
              ...where,
              bases: [...new Set([dir, ""])],
              name: `${prefix}${rel}:${part}`,
              file: rel,
              sources: r.line ? [`${rel}:${r.line}`] : [rel],
            },
          ),
        );
      }
    }
  for (const b of files.blocked)
    all.push({
      shown: {
        name: `${prefix}${b.file}`,
        status: "BLOCKED",
        environment: "Unknown",
        evidence: [],
        sources: [b.file],
        variables: [],
        missing: [],
        notes: [`Not read: ${b.why}.`],
      },
      files: [files.uri(b.file)],
    });
  await hints(all, recipes);
  return { all, looked: [...new Set(looked)], notes };
}

/** The folder of the package that a file is part of. */
function projectOf(f: string, manifests: string[]): string {
  const dirs = new Set(manifests.map(dirOf));
  for (let d = dirOf(f); d; d = dirOf(d)) if (dirs.has(d)) return d;
  return "";
}

/** What one configuration says about another one. */
async function hints(all: Config[], recipes: Recipe[]) {
  const services = new Set(
    recipes
      .filter((r) => r.about === "docker compose")
      .map((r) => r.part!.toLowerCase()),
  );
  for (const { shown } of all) {
    if (shown.host && services.has(shown.host.toLowerCase()))
      shown.notes.push(
        `${shown.host} is a service of docker compose: the name works inside of its network only, not from this computer`,
      );
  }
  // the same names in .env and .env.local: the second one is what the application takes
  for (const { shown } of all) {
    const [file, part] = splitName(shown.name);
    if (!/\.env$/.test(file) || shown.status !== "COMPLETE") continue;
    const local = all.find(
      (c) =>
        c.shown.name === `${file}.local:${part}` &&
        c.shown.status === "COMPLETE",
    );
    if (local)
      shown.notes.push(
        `${file}.local has other values, and most tools take those`,
      );
  }
}
const splitName = (n: string): [string, string] => {
  const i = n.lastIndexOf(":");
  return i < 0 ? [n, ""] : [n.slice(0, i), n.slice(i + 1)];
};
