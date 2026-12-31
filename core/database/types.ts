/** Databases the user has set up, and what a query of one returns. Pure data; the chat uses it too. */

export type DatabaseKind = "postgres" | "sqlite";
export type SslMode =
  /** no encryption */
  | "off"
  /** encrypted; who the server is, is not checked */
  | "require"
  /** encrypted, with a certificate for this host */
  | "verify";

export interface DatabaseProfile {
  id: string;
  /** What the user and the model call it. */
  name: string;
  kind: DatabaseKind;
  /** Whether `db_write` can be used with it at all. Each write is approved on top of that. */
  access: "read" | "write";
  /** Uri of the workspace folder it is for; missing: for all. */
  workspace?: string;
  /** Set up from a configuration of the project (core/database/config), which has to stay as it was. */
  source?: { config: string };
  // PostgreSQL
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  ssl?: SslMode;
  /** A file with the certificate of the authority, for "verify". */
  caFile?: string;
  // SQLite
  file?: string;
}

/** As it is shown: with its state, without anything secret. */
export interface DatabaseInfo extends DatabaseProfile {
  status: "connected" | "not-connected" | "error";
  /** The one that is meant when none is named. */
  active: boolean;
  hasPassword: boolean;
  server?: string;
  error?: string;
}

export interface DatabaseLimits {
  /** Rows of one answer. */
  rows: number;
  /** Seconds until a query is ended. */
  seconds: number;
  /** Queries of one connection at the same time. */
  concurrent: number;
  /** Connections that are open at the same time. */
  connections: number;
  /** Rows that go into a dataset with `save_as`. */
  saved: number;
}
export const DEFAULT_LIMITS: DatabaseLimits = {
  rows: 200,
  seconds: 30,
  concurrent: 3,
  connections: 5,
  saved: 200_000,
};
export const MOST_LIMITS: DatabaseLimits = {
  rows: 5000,
  seconds: 600,
  concurrent: 10,
  connections: 20,
  saved: 2_000_000,
};

export type Cell = string | number | boolean | null;
export interface Column {
  name: string;
  /** As the database calls it. */
  type?: string;
}
export interface Rows {
  columns: Column[];
  rows: Cell[][];
  /** There are more than were asked for. */
  more: boolean;
  /** Ended early because the answer got too big, not because of the number of rows. */
  tooBig?: boolean;
  ms: number;
}

export interface TableRef {
  schema?: string;
  name: string;
}
export interface TableSummary extends TableRef {
  kind: "table" | "view" | "materialized view" | "virtual table";
  /** Missing where the database does not know and counting took too long. */
  count?: { n: number; exact: boolean };
  bytes?: number;
  columns: number;
  comment?: string;
}
export interface TableColumn {
  name: string;
  type: string;
  nullable: boolean;
  default?: string;
  /** Place in the primary key, from 1. */
  key?: number;
  generated?: boolean;
  comment?: string;
}
export interface ForeignKey {
  from: TableRef;
  columns: string[];
  to: TableRef;
  references: string[];
  onDelete?: string;
}
export interface TableDetails extends TableSummary {
  fields: TableColumn[];
  foreignKeys: ForeignKey[];
  referencedBy: ForeignKey[];
  indexes: { name: string; columns: string; unique: boolean; note?: string }[];
  checks: string[];
  /** Columns that no two rows may share, the primary key not among them. */
  uniques: string[][];
}

export interface QueryRecord {
  id: string;
  connection: string;
  sql: string;
  at: number;
  ms?: number;
  rows?: number;
  state: "running" | "done" | "failed" | "cancelled" | "timed out";
  write?: boolean;
  error?: string;
}
