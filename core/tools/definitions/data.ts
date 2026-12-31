import type { Tool } from "../..";
import { FORMAT_NAMES } from "../../datasets/format";
import { PURPOSE } from "../approval/plan";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";
import { PARAMS } from "./database";

const SOURCE = {
  type: "string",
  description:
    "Dataset name, result of an earlier query (result_3), file (data/sales.csv) or table of a connection (shop:orders)",
};
/** For what is in no dataset: what the user has typed, what a page or a test run says. */
const GIVEN = {
  data: {
    type: "array",
    items: { type: "object" },
    description:
      'Instead of source, rows that are in the conversation: [{"tool":"A","ms":120}]. Every number is checked against it',
  },
  from: {
    type: "string",
    description: "With data: where it is from (user, source id, test run)",
  },
};
const LABELS = {
  type: "object",
  description: 'Shown names of columns: {"total_amount":"Revenue"}',
};
const NOTE = {
  type: "string",
  description: "One sentence below the title",
};
const FORMAT = `${FORMAT_NAMES.join(", ")}`;
const COLUMNS = { type: "array", items: { type: "string" } };
const WHERE = { type: "string", description: "SQL condition: amount > 0" };

const dataTool = (
  name: BuiltInToolNames,
  displayTitle: string,
  [wouldLikeTo, isCurrently, hasAlready]: [string, string, string],
  description: string,
  properties: Record<string, unknown>,
  required: string[] = [],
): Tool => ({
  type: "function",
  displayTitle,
  wouldLikeTo,
  isCurrently,
  hasAlready,
  readonly: true,
  isInstant: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name,
    description,
    parameters: { type: "object", required, properties },
  },
  defaultToolPolicy: "allowedWithoutPermission",
  toolCallIcon: "TableCellsIcon",
});

export const dataInspectTool = dataTool(
  BuiltInToolNames.DataInspect,
  "Inspect Data",
  ["look at data", "looking at data", "looked at data"],
  "Look at a CSV, TSV, JSON or JSONL file or a dataset without reading it into the conversation. Without source: what there is. mode schema: columns, types, missing values, problems found while reading (default). preview: the first rows. profile: examples, range, mean, most frequent value of each column.",
  {
    source: SOURCE,
    mode: { type: "string", enum: ["schema", "preview", "profile"] },
    columns: COLUMNS,
    delimiter: { type: "string", description: "Only if it was guessed wrong" },
    encoding: { type: "string", description: "e.g. windows-1251" },
    header: { type: "boolean", description: "Whether the first line is names" },
  },
);

export const dataQueryTool = dataTool(
  BuiltInToolNames.DataQuery,
  "Query Data",
  ["query data", "querying data", "queried data"],
  "One SELECT over datasets and files, in SQLite's SQL: filter, group, join, derive, convert, remove duplicates. sources gives files a name for the SQL. save_as keeps the result as a dataset. The source files are never changed.",
  {
    sql: { type: "string" },
    sources: {
      type: "object",
      description: '{"sales": "data/sales.csv", "o": "shop:orders"}',
    },
    params: PARAMS,
    limit: { type: "number", description: "Rows (default 50)" },
    offset: { type: "number" },
    save_as: { type: "string", description: "Name of the new dataset" },
  },
  ["sql"],
);

export const dataAnalyzeTool = dataTool(
  BuiltInToolNames.DataAnalyze,
  "Analyze Data",
  ["analyze data", "analyzing data", "analyzed data"],
  "Statistics over all rows, with how they were calculated. Use this instead of calculating yourself. summary: n, sum, mean, median, sd, percentiles (by: for each group). frequency: how often each value. missing. duplicates. correlation (method pearson or spearman). outliers (method iqr or zscore). timeseries: metric of value per unit of date, gaps are named.",
  {
    source: SOURCE,
    operation: {
      type: "string",
      enum: [
        "summary",
        "frequency",
        "missing",
        "duplicates",
        "correlation",
        "outliers",
        "timeseries",
      ],
    },
    columns: COLUMNS,
    by: { type: "string", description: "Column to group by" },
    where: WHERE,
    method: {
      type: "string",
      enum: ["pearson", "spearman", "iqr", "zscore"],
    },
    date: { type: "string", description: "timeseries: column of dates" },
    value: { type: "string", description: "timeseries: column of numbers" },
    unit: {
      type: "string",
      enum: ["day", "week", "month", "quarter", "year"],
    },
    metric: { type: "string", enum: ["sum", "avg", "count", "min", "max"] },
    limit: { type: "number" },
  },
  ["source", "operation"],
);

export const dataChartTool = dataTool(
  BuiltInToolNames.DataChart,
  "Chart",
  ["draw a chart", "drawing a chart", "drew a chart"],
  "Draw a chart in the chat, from a dataset, a result, a file or a query over them. bar: compare names. line, area: over time. histogram: distribution of x. scatter: two numbers. pie: few parts of a whole. If x repeats, aggregate says how the values are put together. Never write a chart as HTML, SVG, Mermaid or text, and never estimate a value. Then explain it in a sentence or two. Returns an id for data_report.",
  {
    type: {
      type: "string",
      enum: ["bar", "line", "area", "scatter", "histogram", "pie"],
    },
    source: SOURCE,
    sql: { type: "string", description: "Instead of source: a SELECT" },
    ...GIVEN,
    x: { type: "string", description: "Column; for histogram the numbers" },
    y: {
      ...COLUMNS,
      description: "Column with the values, or several",
    },
    group: { type: "string", description: "Column: one series per value" },
    aggregate: { type: "string", enum: ["sum", "avg", "count", "min", "max"] },
    stacked: {
      type: "boolean",
      description: "bar, area: on top of each other",
    },
    bins: { type: "number" },
    title: { type: "string" },
    note: NOTE,
    labels: LABELS,
    unit: { type: "string", description: "Of the values: EUR, ms, orders" },
    format: {
      type: "string",
      description: `Of the values: ${FORMAT}. percent: 12 is 12%, ratio: 0.12 is 12%`,
    },
    x_format: { type: "string", description: "Of x: month, date, integer" },
  },
  ["type", "x"],
);

export const dataTableTool = dataTool(
  BuiltInToolNames.DataTable,
  "Table",
  ["show a table", "putting a table together", "showed a table"],
  "Show the user a table in the chat that can be sorted, paged, copied and saved: rows of a dataset, a result (result_3), a file, a query over them, or a comparison given as data. For more than a few rows, or if the user wants to work with them; small ones can be Markdown. Do not write the rows out again afterwards. summary=true: key figures of each column instead of the rows.",
  {
    source: SOURCE,
    sql: { type: "string", description: "Instead of source: a SELECT" },
    ...GIVEN,
    columns: { ...COLUMNS, description: "Which ones, in this order" },
    sort: { type: "string", description: "revenue desc" },
    title: { type: "string" },
    note: NOTE,
    labels: LABELS,
    formats: {
      type: "object",
      description: `Column: format as in data_chart, {"total":"currency:EUR"}`,
    },
    summary: { type: "boolean" },
  },
);

export const dataReportTool = dataTool(
  BuiltInToolNames.DataReport,
  "Report",
  ["write a report", "writing a report", "wrote a report"],
  "Put the result of an analysis together for the user. You give question, findings and what you assumed; sources, queries, row counts and data problems are added from what was really run. Only findings that a tool has returned. data_export writes it to a file.",
  {
    question: { type: "string" },
    findings: {
      type: "array",
      items: { type: "string" },
      description: "Each with its numbers",
    },
    datasets: {
      ...COLUMNS,
      description: "Names of the datasets the findings are from",
    },
    charts: { ...COLUMNS, description: "Ids from data_chart" },
    assumptions: COLUMNS,
    limitations: COLUMNS,
    title: { type: "string" },
  },
  ["question", "findings"],
);

export const dataExportTool: Tool = {
  ...dataTool(
    BuiltInToolNames.DataExport,
    "Export Data",
    ["write data to a file", "writing data to a file", "wrote data to a file"],
    "Write a dataset (csv, tsv, json, jsonl, md by the ending of path) or a report (md) to a file of the workspace. The user approves it. An existing file is only replaced with overwrite=true.",
    {
      source: { type: "string", description: "Dataset, or report-1" },
      path: { type: "string" },
      overwrite: { type: "boolean" },
      purpose: PURPOSE,
    },
    ["source", "path"],
  ),
  readonly: false,
  defaultToolPolicy: "allowedWithPermission",
  // a file that is there is not replaced without a look
  evaluateToolCallPolicy: (base, args) =>
    base === "disabled" || args.overwrite !== true
      ? base
      : "allowedWithPermission",
};
