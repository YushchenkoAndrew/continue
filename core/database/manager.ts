import { createHash } from "node:crypto";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import type { IDE } from "..";
import { isSecurityConcern } from "../indexing/ignore";
import { redactSecretText } from "../tools/memory/memoryStore";
import { leadsOutOfWorkspace } from "../tools/policies/realPath";
import { findInWorkspace } from "../util/workspacePath";
import { Checked, checkSource } from "./config/use";
import { Connect, DatabaseError, Driver } from "./driver";
import { connectPostgres } from "./postgres";
import { connectSqlite } from "./sqlite";
import {
  limits,
  passwordOf,
  problemOf,
  profiles,
  removeProfile,
  saveProfile,
} from "./store";
import type { DatabaseInfo, DatabaseProfile, QueryRecord } from "./types";

const CONNECT: Record<DatabaseProfile["kind"], Connect> = {
  postgres: connectPostgres,
  sqlite: connectSqlite,
};
const HISTORY = 100;
const HELLO_MS = 10_000;

export interface Connection {
  profile: DatabaseProfile;
  driver: Driver;
  server: string;
  gate: ReturnType<typeof limiter>;
  /** Of the configuration it was set up from, if it was. */
  checked?: Checked;
}

/** The connections of this window, what runs on them and what has run. */
export class DatabaseManager {
  private static instance = new DatabaseManager();
  static getInstance = () => DatabaseManager.instance;

  private open = new Map<string, Connection>();
  private errors = new Map<string, string>();
  /** Files of the workspace that were opened by path; for this window only. */
  private files = new Map<string, DatabaseProfile>();
  private active: string | undefined;
  private records: QueryRecord[] = [];
  private running = new Map<string, AbortController>();
  private last = 0;

  private async all(ide: IDE): Promise<DatabaseProfile[]> {
    return [...(await profiles(ide)), ...this.files.values()];
  }

  async list(ide: IDE): Promise<DatabaseInfo[]> {
    return Promise.all(
      (await this.all(ide)).map(async (p) => ({
        ...p,
        status: this.open.has(p.id)
          ? ("connected" as const)
          : this.errors.has(p.id)
            ? ("error" as const)
            : ("not-connected" as const),
        active: this.active === p.id,
        hasPassword: p.kind === "postgres" && !!(await passwordOf(ide, p.id)),
        server: this.open.get(p.id)?.server,
        error: this.errors.get(p.id),
      })),
    );
  }

  // ---------------------------------------------------------------- settings

  async save(
    ide: IDE,
    given: Partial<DatabaseProfile>,
    password?: string,
  ): Promise<DatabaseProfile> {
    const p = await saveProfile(ide, given, password);
    // what is open was opened with the settings from before
    await this.disconnect(p.id);
    return p;
  }

  async remove(ide: IDE, id: string): Promise<void> {
    await this.disconnect(id);
    if (!this.files.delete(id)) await removeProfile(ide, id);
  }

  /** Whether the settings work, without keeping them or anything open. */
  async test(
    ide: IDE,
    p: DatabaseProfile,
    password?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const problem = problemOf(p, []);
    if (problem) throw new Error(problem);
    const driver = CONNECT[p.kind](
      p,
      password ?? (p.id ? await passwordOf(ide, p.id) : undefined),
      { concurrent: 1 },
    );
    try {
      return await unlessStopped(driver.hello(HELLO_MS), signal);
    } finally {
      await closed(driver, signal);
    }
  }

  // ---------------------------------------------------------------- open and close

  /** By name or id. */
  async find(ide: IDE, name: string): Promise<DatabaseProfile> {
    const all = await this.all(ide);
    const p =
      all.find((x) => x.id === name) ??
      all.find((x) => x.name.toLowerCase() === name.trim().toLowerCase());
    if (p) return p;
    throw new DatabaseError(
      all.length === 0
        ? "There is no database connection yet. db_find_config shows what the project is configured for; the user can also add one in Settings → Databases; a SQLite file of the workspace can be opened with db_connect file=…"
        : `There is no connection "${name}". There are: ${all.map((x) => x.name).join(", ")}.`,
      "missing",
    );
  }

  async connect(
    ide: IDE,
    name: string,
    signal?: AbortSignal,
  ): Promise<Connection> {
    const p = await this.find(ide, name);
    const is = this.open.get(p.id);
    if (is) {
      await this.sameAsApproved(ide, is);
      this.active = p.id;
      return is;
    }
    const checked = p.source && (await checkSource(ide, p));
    const { connections, concurrent } = limits();
    if (this.open.size >= connections)
      throw new DatabaseError(
        `${this.open.size} connections are open, which is the limit. Disconnect one first.`,
      );
    const driver = CONNECT[p.kind](p, await passwordOf(ide, p.id), {
      concurrent,
    });
    try {
      const c: Connection = {
        profile: p,
        driver,
        server: await unlessStopped(driver.hello(HELLO_MS), signal),
        gate: limiter(concurrent),
        ...(checked && { checked }),
      };
      this.open.set(p.id, c);
      this.errors.delete(p.id);
      this.active = p.id;
      return c;
    } catch (e) {
      await closed(driver, signal);
      this.errors.set(p.id, e instanceof Error ? e.message : String(e));
      throw e;
    }
  }

  /** A SQLite file in the workspace, read-only, for as long as the window is open. */
  async connectFile(ide: IDE, given: string): Promise<Connection> {
    const { uri, outside } = await findInWorkspace(given, ide);
    if (!uri || outside || (await leadsOutOfWorkspace(uri, ide)))
      throw new DatabaseError(
        `There is no ${given} in the workspace. A file outside of it is added by the user in Settings → Databases.`,
        "missing",
      );
    // a database is on that list for its ending alone; the user is asked for each file
    if (
      isSecurityConcern(path.basename(given).replace(/\.(db3?|sqlite3?)$/i, ""))
    )
      throw new DatabaseError(`${given} may hold credentials.`, "refused");
    const file = uri.startsWith("file:") ? fileURLToPath(uri) : uri;
    const all = await this.all(ide);
    const saved = all.find((p) => p.file === file);
    if (saved) return this.connect(ide, saved.id);
    let name = path
      .basename(file)
      .replace(/\.\w+$/, "")
      .replace(/[^\w .-]/g, "_");
    while (all.some((p) => p.name.toLowerCase() === name.toLowerCase()))
      name += "-file";
    const id = `file-${createHash("sha256").update(file).digest("hex").slice(0, 8)}`;
    this.files.set(id, { id, name, kind: "sqlite", access: "read", file });
    try {
      return await this.connect(ide, id);
    } catch (e) {
      this.files.delete(id);
      this.errors.delete(id);
      throw e;
    }
  }

  /** The one that is meant: named, the active one, or the only one. */
  async current(ide: IDE, name?: string): Promise<Connection> {
    if (name) {
      const p = await this.find(ide, name);
      const c = this.open.get(p.id);
      if (c) return this.sameAsApproved(ide, c);
      throw new DatabaseError(
        `${p.name} is not connected. Call db_connect connection="${p.name}" first.`,
        "connection",
      );
    }
    const c = this.open.get(this.active ?? "") ?? [...this.open.values()][0];
    if (c) return this.sameAsApproved(ide, c);
    const all = await this.all(ide);
    throw new DatabaseError(
      all.length === 0
        ? "No database is connected and none is set up. db_find_config shows what the project is configured for; the user can also add one in Settings → Databases; a SQLite file of the workspace can be opened with db_connect file=…"
        : `No database is connected. Call db_connect with one of: ${all.map((x) => x.name).join(", ")}.`,
      "connection",
    );
  }

  /** What the project says has changed: the connection with the old values is closed. */
  private async sameAsApproved(ide: IDE, c: Connection): Promise<Connection> {
    if (!c.profile.source) return c;
    try {
      c.checked = await checkSource(ide, c.profile, c.checked);
      return c;
    } catch (e) {
      await this.disconnect(c.profile.id);
      this.errors.set(c.profile.id, (e as Error).message);
      throw e;
    }
  }

  /** Something that Stop ends, by the id of its call. */
  async stoppable<T>(
    toolCallId: string | undefined,
    job: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const abort = new AbortController();
    if (toolCallId) this.running.set(toolCallId, abort);
    try {
      return await job(abort.signal);
    } finally {
      if (toolCallId) this.running.delete(toolCallId);
    }
  }

  use(id: string): void {
    if (this.open.has(id)) this.active = id;
  }

  async disconnect(id: string): Promise<boolean> {
    const c = this.open.get(id);
    this.errors.delete(id);
    if (!c) return false;
    this.open.delete(id);
    if (this.active === id) this.active = [...this.open.keys()].at(-1);
    for (const r of this.records)
      if (r.state === "running" && r.connection === c.profile.name)
        this.running.get(r.id)?.abort();
    await c.driver.close();
    return true;
  }

  // ---------------------------------------------------------------- what runs

  /** Runs something on a connection: with its turn, a record, and a way to stop it. */
  async run<T>(
    c: Connection,
    o: { sql: string; write?: boolean; toolCallId?: string },
    job: (signal: AbortSignal) => Promise<T>,
    rows?: (r: T) => number | undefined,
  ): Promise<{ result: T; record: QueryRecord }> {
    const record: QueryRecord = {
      id: `Q${++this.last}`,
      connection: c.profile.name,
      // a value can stand in the text itself
      sql: redactSecretText(o.sql).slice(0, 2000),
      at: Date.now(),
      state: "running",
      ...(o.write && { write: true }),
    };
    this.records.push(record);
    this.records.splice(0, this.records.length - HISTORY);
    const abort = new AbortController();
    const ids = [record.id, ...(o.toolCallId ? [o.toolCallId] : [])];
    ids.forEach((id) => this.running.set(id, abort));
    const release = await c.gate();
    const began = Date.now();
    try {
      const result = await job(abort.signal);
      Object.assign(record, { state: "done", rows: rows?.(result) });
      return { result, record };
    } catch (e) {
      const why = e instanceof DatabaseError ? e.why : "other";
      record.state =
        why === "cancelled"
          ? "cancelled"
          : why === "timeout"
            ? "timed out"
            : "failed";
      record.error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      throw e;
    } finally {
      record.ms = Date.now() - began;
      release();
      ids.forEach((id) => this.running.delete(id));
    }
  }

  /** By the id of the query or of the call that started it. */
  cancel(id: string): boolean {
    const r = this.running.get(id);
    r?.abort();
    return !!r;
  }

  history = (): QueryRecord[] => [...this.records].reverse();
}

/** A server that does not answer is not waited for once the user has stopped it. */
async function closed(driver: Driver, signal?: AbortSignal): Promise<void> {
  const end = driver.close();
  if (signal?.aborted) end.catch(() => undefined);
  else await end;
}

function unlessStopped<T>(job: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return job;
  const stopped = () =>
    new DatabaseError("Cancelled before it was connected.", "cancelled");
  if (signal.aborted) {
    job.catch(() => undefined);
    return Promise.reject(stopped());
  }
  return new Promise<T>((resolve, reject) => {
    signal.addEventListener("abort", () => reject(stopped()), { once: true });
    job.then(resolve, reject);
  });
}

function limiter(max: number) {
  let free = max;
  const waiting: (() => void)[] = [];
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else free++;
  };
  return () =>
    new Promise<() => void>((resolve) => {
      if (free > 0) {
        free--;
        resolve(release);
      } else waiting.push(() => resolve(release));
    });
}
