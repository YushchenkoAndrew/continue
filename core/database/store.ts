import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import type { IDE } from "..";
import { getContinueGlobalPath } from "../util/paths";
import {
  DatabaseLimits,
  DatabaseProfile,
  DEFAULT_LIMITS,
  MOST_LIMITS,
} from "./types";

/**
 * The connections of the user, in `~/.continue/databases.json`: names and addresses, never a password.
 * Passwords are with the editor (ide.writeSecrets: encrypted, the key in the SecretStorage of VS Code).
 */
interface Stored {
  version: 1;
  connections: DatabaseProfile[];
  limits?: Partial<DatabaseLimits>;
}

const file = () => path.join(getContinueGlobalPath(), "databases.json");
const secretOf = (id: string) => `database-${id}`;
const approvedKey = (id: string) => `database-${id}-approved`;

function load(): Stored {
  let raw: string;
  try {
    raw = fs.readFileSync(file(), "utf8");
  } catch {
    return { version: 1, connections: [] };
  }
  try {
    const s = JSON.parse(raw);
    return {
      version: 1,
      connections: (Array.isArray(s.connections) ? s.connections : []).filter(
        (p: DatabaseProfile) => p?.id && p.name && p.kind,
      ),
      limits: s.limits,
    };
  } catch {
    throw new Error(
      `${file()} is not valid JSON. Correct it, or remove it to begin again.`,
    );
  }
}

function write(s: Stored) {
  const tmp = `${file()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file());
}

export function limits(): DatabaseLimits {
  const own = load().limits ?? {};
  const out = { ...DEFAULT_LIMITS };
  for (const k of Object.keys(out) as (keyof DatabaseLimits)[]) {
    const n = Math.trunc(Number(own[k]));
    if (n > 0) out[k] = Math.min(n, MOST_LIMITS[k]);
  }
  return out;
}
export const setLimits = (l: Partial<DatabaseLimits>) =>
  write({ ...load(), limits: l });

export async function profiles(ide: IDE): Promise<DatabaseProfile[]> {
  const here = await ide.getWorkspaceDirs();
  return load().connections.filter(
    (p) => !p.workspace || here.includes(p.workspace),
  );
}

const NAME = /^[\w][\w .-]{0,39}$/;

/** What is wrong with a profile; undefined when nothing is. */
export function problemOf(
  p: DatabaseProfile,
  others: DatabaseProfile[],
): string | undefined {
  if (!NAME.test(p.name ?? ""))
    return "The name can have letters, digits, spaces, dots and dashes, up to 40.";
  if (
    others.some(
      (o) => o.id !== p.id && o.name.toLowerCase() === p.name.toLowerCase(),
    )
  )
    return `There is a connection called ${p.name} already.`;
  if (p.kind === "sqlite")
    return p.file && path.isAbsolute(p.file)
      ? undefined
      : "The file is needed, with its whole path.";
  if (p.kind !== "postgres") return "Only PostgreSQL and SQLite are supported.";
  if (!p.host) return "The host is needed.";
  // an address with a password in it would be stored in plain text
  if (/[@\s?]|:\/\//.test(p.host))
    return "Host is a name or an address, not a connection string. Database, user and password have their own fields.";
  if (!p.user) return "The user is needed.";
  const port = p.port ?? 5432;
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    return "The port is a number from 1 to 65535.";
  if (p.caFile && !path.isAbsolute(p.caFile))
    return "The certificate file is needed with its whole path.";
  return undefined;
}

const FIELDS = {
  postgres: ["host", "port", "database", "user", "ssl", "caFile"],
  sqlite: ["file"],
} as const;

/** `password`: undefined keeps the one that is there, "" removes it. */
export async function saveProfile(
  ide: IDE,
  given: Partial<DatabaseProfile>,
  password: string | undefined,
): Promise<DatabaseProfile> {
  const s = load();
  const kind = given.kind === "sqlite" ? "sqlite" : "postgres";
  const p: DatabaseProfile = {
    id: s.connections.some((c) => c.id === given.id)
      ? given.id!
      : randomUUID().slice(0, 8),
    name: String(given.name ?? "").trim(),
    kind,
    access: given.access === "write" ? "write" : "read",
    ...(given.workspace && { workspace: given.workspace }),
  };
  // nothing but the known fields: a password in another one is not stored
  for (const f of FIELDS[kind])
    if (given[f] !== undefined && given[f] !== "")
      Object.assign(p, { [f]: given[f] });
  // values that the user has typed are not those of the project any more
  const was = s.connections.find((c) => c.id === p.id);
  const source = given.source?.config;
  if (
    source &&
    (was?.source?.config !== source ||
      password !== undefined ||
      FIELDS[kind].every((f) => was[f] === p[f]))
  )
    p.source = { config: source };
  const problem = problemOf(p, s.connections);
  if (problem) throw new Error(problem);
  if (password !== undefined)
    await ide.writeSecrets({ [secretOf(p.id)]: password });
  const at = s.connections.findIndex((c) => c.id === p.id);
  if (at < 0) s.connections.push(p);
  else s.connections[at] = p;
  write(s);
  return p;
}

export async function removeProfile(ide: IDE, id: string): Promise<void> {
  const s = load();
  write({ ...s, connections: s.connections.filter((c) => c.id !== id) });
  await ide.writeSecrets({ [secretOf(id)]: "", [approvedKey(id)]: "" });
}

/** A hash of all values that the user has approved, the password among them; encrypted as that is. */
export const rememberApproved = (ide: IDE, id: string, hash: string) =>
  ide.writeSecrets({ [approvedKey(id)]: hash });
export async function approvedOf(ide: IDE, id: string) {
  try {
    return (await ide.readSecrets([approvedKey(id)]))[approvedKey(id)];
  } catch {
    return undefined;
  }
}

export async function passwordOf(
  ide: IDE,
  id: string,
): Promise<string | undefined> {
  try {
    return (await ide.readSecrets([secretOf(id)]))[secretOf(id)] || undefined;
  } catch {
    // the key of the editor is another one now: like no password, it has to be entered again
    return undefined;
  }
}
