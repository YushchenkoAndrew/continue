/** Addresses of databases in one line. A problem is described without a part of the address. */
import type { SslMode } from "../types";
import type { Resolved } from "./types";

export type Parsed =
  | { ok: Partial<Resolved> & Pick<Resolved, "kind">; notes: string[] }
  | { problem: string }
  | { other: string };

const POSTGRES =
  /^(?:jdbc:)?(?:postgres(?:ql)?|pgsql|postgis|timescale(?:db)?|cockroach(?:db)?)(?:\+\w+)?:\/\//i;
const SQLITE = /^(?:jdbc:)?(?:sqlite3?|better-sqlite3?)(?:\+\w+)?:|^file:/i;
const OTHERS: [RegExp, string][] = [
  [/^(?:jdbc:)?(?:mysql|mariadb)/i, "MySQL"],
  [/^mongodb/i, "MongoDB"],
  [/^(?:jdbc:)?(?:sqlserver|mssql)/i, "SQL Server"],
  [/^rediss?:/i, "Redis"],
  [/^(?:jdbc:)?oracle/i, "Oracle"],
  [/^prisma(\+postgres)?:/i, "Prisma Accelerate"],
  [/^libsql:/i, "libSQL (a remote server)"],
];

export const isDatabaseUrl = (s: string) =>
  POSTGRES.test(s) || SQLITE.test(s) || OTHERS.some(([re]) => re.test(s));

export function sslFrom(mode: string | undefined): SslMode | undefined {
  switch (mode?.toLowerCase()) {
    case undefined:
    case "":
      return undefined;
    case "disable":
    case "false":
    case "0":
    case "off":
    case "no":
      return "off";
    case "verify-ca":
    case "verify-full":
      return "verify";
    // `prefer` and `allow` would go on without encryption; that is not done silently here
    default:
      return "require";
  }
}

const decode = (s: string): string | undefined => {
  try {
    return decodeURIComponent(s);
  } catch {
    return undefined;
  }
};

export function parseUrl(given: string): Parsed {
  const url = given.trim();
  const other = OTHERS.find(([re]) => re.test(url));
  if (other) return { other: other[1] };
  if (SQLITE.test(url)) return sqliteUrl(url);
  if (!POSTGRES.test(url))
    return { problem: "it is not an address of a database" };
  const rest = url.replace(POSTGRES, "");
  const end = rest.search(/[/?#]/);
  const authority = end < 0 ? rest : rest.slice(0, end);
  const tail = end < 0 ? "" : rest.slice(end);
  // a / or # in a password ends the address there, and what comes after it would be taken for the database
  if (
    /@/.test(tail.split("?")[0]) ||
    (tail.startsWith("#") && !authority.includes("@"))
  )
    return {
      problem:
        "the password has signs in it that have to be written encoded (/ as %2F, # as %23, ? as %3F, @ as %40)",
    };
  const at = authority.lastIndexOf("@");
  const login = at < 0 ? "" : authority.slice(0, at);
  const place = authority.slice(at + 1);
  const colon = login.indexOf(":");
  const user = decode(colon < 0 ? login : login.slice(0, colon));
  const password = colon < 0 ? undefined : decode(login.slice(colon + 1));
  if (user === undefined || (colon >= 0 && password === undefined))
    return {
      problem:
        "user or password have a % that is not an encoded sign (% is written %25)",
    };
  if (place.includes(",")) return { problem: "it names several hosts" };
  const hp = /^(\[[0-9a-f:.]+\]|[^:]*)(?::(\d*))?$/i.exec(place);
  if (!hp) return { problem: "host and port are not readable" };
  const [path, query = ""] = tail.replace(/#.*$/, "").split(/\?(.*)/s);
  const q = new URLSearchParams(query);
  const database = decode(path.replace(/^\//, ""));
  const ssl = sslFrom(q.get("sslmode") ?? q.get("ssl") ?? undefined);
  const socket = q.get("host");
  const ca = q.get("sslrootcert");
  const notes: string[] = [];
  if (q.get("schema") && q.get("schema") !== "public")
    notes.push(
      `the project works in the schema ${/^\w+$/.test(q.get("schema")!) ? q.get("schema") : "that the address names"}`,
    );
  if (q.get("options"))
    notes.push(
      "the address has options for the server, which are not used here",
    );
  return {
    ok: {
      kind: "postgres",
      ...((socket || hp[1]) && {
        host: (socket || hp[1]).replace(/^\[|\]$/g, ""),
      }),
      ...(hp[2] && { port: Number(hp[2]) }),
      ...(database && { database }),
      ...((user || q.get("user")) && { user: user || q.get("user")! }),
      ...((password || q.get("password")) && {
        password: password || q.get("password")!,
      }),
      ...(ssl && { ssl }),
      ...(ca && ca !== "system" && { caFile: ca }),
    },
    notes,
  };
}

/** `file` as it is written: relative to what, is known by whoever has read it. */
function sqliteUrl(url: string): Parsed {
  let file = url.replace(/^(?:jdbc:)?[\w+-]+:/i, "");
  // sqlite:///data/x.db is relative, sqlite:////data/x.db is not; file:///x.db is not
  if (/^file:/i.test(url))
    file = file.replace(/^\/\/(?:localhost)?(?=\/)/, "").replace(/^\/\//, "");
  else if (file.startsWith("///")) file = file.slice(3);
  else if (file.startsWith("//")) file = file.slice(2);
  file = decode(file.replace(/\?.*$/s, "")) ?? "";
  if (/^\/[A-Za-z]:[\\/]/.test(file)) file = file.slice(1);
  if (!file || /^:memory:$/i.test(file) || /mode=memory/i.test(url))
    return { problem: "the database is only in memory" };
  return { ok: { kind: "sqlite", file }, notes: [] };
}

/** `Host=…;Port=…;Username=…` of .NET, `host=… dbname=…` of libpq, `Data Source=x.db`. */
export function parsePairs(s: string): Parsed {
  const pairs = new Map<string, string>();
  const dotnet =
    s.includes(";") ||
    /^\s*(data source|filename)\s*=/i.test(s) ||
    s.split("=").length === 2;
  const re = dotnet
    ? /([\w ]+?)\s*=\s*("(?:[^"]|"")*"|'(?:[^']|'')*'|[^;]*)(?:;|$)/g
    : /(\w+)\s*=\s*('(?:\\.|[^'])*'|\S+)/g;
  for (const m of s.matchAll(re))
    pairs.set(
      m[1].trim().toLowerCase().replace(/\s/g, ""),
      m[2].trim().replace(/^(["'])([\s\S]*)\1$/, "$2"),
    );
  const get = (...k: string[]) =>
    k.map((x) => pairs.get(x)).find((v) => v !== undefined && v !== "");
  const file = get("datasource", "filename");
  if (file && !get("host", "username", "userid", "uid", "initialcatalog"))
    return /^:memory:$/i.test(file)
      ? { problem: "the database is only in memory" }
      : { ok: { kind: "sqlite", file }, notes: [] };
  const server = get("host", "server");
  if (!server) return { problem: "it is not an address of a database" };
  if (
    get("initialcatalog", "trustedconnection", "integratedsecurity") ||
    /\\|,\d+$/.test(server)
  )
    return { other: "SQL Server" };
  const port = Number(get("port"));
  const ssl = sslFrom(get("sslmode"));
  const [user, password, database] = [
    get("username", "userid", "user", "uid"),
    get("password", "pwd"),
    get("database", "dbname", "db"),
  ];
  return {
    ok: {
      kind: "postgres",
      host: server,
      ...(port && { port }),
      ...(database && { database }),
      ...(user && { user }),
      ...(password && { password }),
      ...(ssl && { ssl }),
    },
    notes: [],
  };
}
