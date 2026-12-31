import type {
  Cell,
  Column,
  DatabaseProfile,
  ForeignKey,
  Rows,
  TableDetails,
  TableRef,
  TableSummary,
} from "./types";

export interface ReadOptions {
  limit: number;
  offset?: number;
  timeoutMs: number;
  /** Characters of all cells together. */
  maxChars: number;
  signal?: AbortSignal;
}

export interface Step {
  sql: string;
  values: unknown[];
  /** More rows than this were not approved: everything is taken back. */
  most?: number;
}
export interface Written {
  /** Rows of each statement; missing where the database does not say. */
  affected: (number | undefined)[];
  /** Of the last statement with RETURNING. */
  returned?: { columns: Column[]; rows: Cell[][] };
  ms: number;
}

/** What the two databases have in common. Everything but `write` is refused by the database if it writes. */
export interface Driver {
  /** The version and who one is; fails where the settings are wrong. */
  hello(timeoutMs: number): Promise<string>;
  read(sql: string, values: unknown[], o: ReadOptions): Promise<Rows>;
  explain(
    sql: string,
    values: unknown[],
    run: boolean,
    o: Pick<ReadOptions, "timeoutMs" | "signal">,
  ): Promise<string>;
  /** About how many rows a write touches, without doing it. */
  impact(
    sql: string,
    values: unknown[],
    count: { table: string; where?: string } | undefined,
  ): Promise<{ rows: number; exact: boolean } | undefined>;
  write(
    steps: Step[],
    o: Pick<ReadOptions, "timeoutMs" | "signal">,
  ): Promise<Written>;
  databases(): Promise<string[]>;
  schemas(): Promise<{ name: string; tables: number }[]>;
  tables(schema?: string): Promise<TableSummary[]>;
  /** Undefined when there is none of this name. */
  table(t: TableRef): Promise<TableDetails | undefined>;
  foreignKeys(schema?: string): Promise<ForeignKey[]>;
  /** All tables with everything about them, in a few queries. */
  details(schema?: string): Promise<TableDetails[]>;
  close(): Promise<void>;
}

export type Connect = (
  profile: DatabaseProfile,
  password: string | undefined,
  o: { concurrent: number },
) => Driver;

/** The database answered that it does not do this; with what can be done about it. */
export class DatabaseError extends Error {
  constructor(
    message: string,
    readonly why:
      | "refused"
      | "missing"
      | "syntax"
      | "connection"
      | "login"
      | "timeout"
      | "cancelled"
      | "locked"
      | "constraint"
      | "other" = "other",
  ) {
    super(message);
  }
}

/** Collects rows until there are enough, or too much text. */
export function collector(o: Pick<ReadOptions, "limit" | "maxChars">) {
  const rows: Cell[][] = [];
  let size = 0;
  let more = false;
  let tooBig = false;
  return {
    rows,
    /** False: that was enough. */
    add(row: Cell[]): boolean {
      if (rows.length >= o.limit) {
        more = true;
        return false;
      }
      const s = row.reduce<number>(
        (n, c) => n + (typeof c === "string" ? c.length : 8),
        0,
      );
      if (rows.length > 0 && size + s > o.maxChars) {
        more = tooBig = true;
        return false;
      }
      size += s;
      rows.push(row);
      return true;
    },
    result: () => ({ more, ...(tooBig && { tooBig }) }),
  };
}

export const bytesNote = (n: number) => `<${n} bytes>`;
