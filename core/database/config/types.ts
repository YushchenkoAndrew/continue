import type { DatabaseKind, SslMode } from "../types";

export type ConfigStatus =
  | "COMPLETE"
  | "INCOMPLETE"
  | "TEMPLATE"
  | "UNSUPPORTED"
  | "INVALID"
  | "BLOCKED";
export type Environment =
  "Development" | "Testing" | "Staging" | "Production" | "Unknown";

/**
 * What a configuration of the project says about its database, as it may be shown: to the user, and
 * without `user` to the model. It is put together from these fields; what is secret is in another
 * object (Resolved) that never leaves the core.
 */
export interface FoundConfig {
  /** How it is called: the file, and what of it: ".env:DATABASE_URL", "config/database.yml:test". */
  name: string;
  status: ConfigStatus;
  kind?: DatabaseKind;
  /** What it is, where it is neither PostgreSQL nor SQLite. */
  other?: string;
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  hasPassword?: boolean;
  ssl?: SslMode;
  /** SQLite: relative to the workspace, or the whole path if it is outside of it. */
  file?: string;
  outside?: boolean;
  environment: Environment;
  /** Why this environment. */
  evidence: string[];
  /** Files that it was taken from, with a line where that helps. */
  sources: string[];
  /** Names of the variables that it is made of. */
  variables: string[];
  /** Names of those that have no value. */
  missing: string[];
  /** What is wrong, and what is worth knowing. Never with a value of a variable. */
  notes: string[];
  /** Name of a connection that is the same database already. */
  saved?: string;
}

/** With everything that is needed to connect. Only for the core, never sent or logged. */
export interface Resolved {
  kind: DatabaseKind;
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
  ssl?: SslMode;
  caFile?: string;
  file?: string;
}

export interface Discovery {
  found: FoundConfig[];
  /** Places that were looked at. */
  looked: string[];
  notes: string[];
}
