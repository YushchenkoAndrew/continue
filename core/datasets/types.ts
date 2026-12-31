import type { Cell } from "../database/types";

/** What the chat shows of a result: the numbers the tool returned, nothing worked out again. */
export type DataView = TableView | ChartView | ReportView | SourcesView;

interface Base {
  title: string;
  /** What it shows, in a sentence of the agent. */
  note?: string;
  /** Where the numbers are from: a connection, a file, a dataset. */
  from: string;
  notes?: string[];
}
export interface TableView extends Base {
  kind: "table";
  /** `key`: the column of the dataset, where it is shown under another name. */
  columns: {
    name: string;
    type?: string;
    numeric?: boolean;
    key?: string;
    format?: string;
  }[];
  /** The first ones; how many are in the chat is limited (VIEW_ROWS). */
  rows: Cell[][];
  /** All of them, as long as the window is open. */
  data?: DataRef;
  /** Shown because the user is to see it, not only as what a query returned. */
  display?: boolean;
  /** "rows 1-50 of about 12,000" */
  shown: string;
  /** Not everything is here. */
  more?: boolean;
  sql?: string;
  access?: "read-only" | "write";
  ms?: number;
}
/** `key` is another one after a restart: a name alone could mean other data by then. */
export interface DataRef {
  name: string;
  key: string;
  rows: number;
}
export type ChartType =
  "bar" | "line" | "area" | "scatter" | "histogram" | "pie";
export interface ChartView extends Base {
  kind: "chart";
  id: string;
  type: ChartType;
  x: string;
  y: string;
  /** Of the values, see format.ts. */
  format?: string;
  /** Of the labels: a month, a date. */
  xFormat?: string;
  /** Bars and areas on top of each other. */
  stacked?: boolean;
  /** Names of the places on the x axis; missing where x is a number. */
  labels?: string[];
  series: {
    name: string;
    /** With labels: one for each of them, null where there is none. */
    values?: (number | null)[];
    points?: [number, number][];
  }[];
}
export interface ReportView extends Base {
  kind: "report";
  id: string;
  markdown: string;
  charts: ChartView[];
}
export interface SourcesView extends Base {
  kind: "sources";
  queries: string[];
  sources: {
    id: string;
    title: string;
    url: string;
    /** Official documentation, or somebody writing about it. */
    official?: boolean;
    /** The page was read, not only found. */
    opened: boolean;
    date?: string;
    error?: string;
  }[];
}

export type DataType =
  "integer" | "number" | "text" | "date" | "datetime" | "boolean" | "empty";

export interface DataColumn {
  name: string;
  type: DataType;
  missing: number;
  /** Values that are not of the type, kept as they are and left out of calculations. */
  other: number;
}

export type Origin =
  | { kind: "file"; path: string; format: string }
  | { kind: "query"; connection: string; sql: string; values?: string }
  | { kind: "derived"; sql: string; from: string[] }
  /** Values that came with the call; `note` says where they are from. */
  | { kind: "given"; note: string };

/** A table in the scratch database. */
export interface Dataset {
  name: string;
  origin: Origin;
  columns: DataColumn[];
  rows: number;
  /** Why there may be more in the source than here. */
  partial?: string;
  /** What was noticed while reading it. */
  issues: string[];
  /** Another one for each time it is filled. */
  version: number;
  key: string;
  /** Made on the way, not kept by the agent under a name: goes first when there is no room. */
  passing?: boolean;
  at: number;
}

export class DataError extends Error {}
