import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import type { ContextItem, IDE, ToolExtras } from "../..";
import { ToolImpl } from ".";
import { DatabaseManager } from "../../database/manager";
import { analyze, profile } from "../../datasets/analyze";
import { chartTable, makeChart } from "../../datasets/chart";
import { badFormat } from "../../datasets/format";
import { givenSet } from "../../datasets/given";
import { ExportFormat, EXPORTS, exportTo } from "../../datasets/export";
import { FORMATS } from "../../datasets/parse";
import { makeReport, reportOf, sourceLine } from "../../datasets/report";
import {
  cellText,
  isNumeric,
  isPrivate,
  many,
  rowsText,
  size,
  viewRows,
  withoutPrivate,
} from "../../datasets/show";
import { DatasetStore } from "../../datasets/store";
import type { Dataset, DataView } from "../../datasets/types";
import { throwIfFileIsSecurityConcern } from "../../indexing/ignore";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { getCleanUriPath } from "../../util/uri";
import { placeInWorkspace } from "../../util/workspacePath";
import { maskSecrets } from "../approval/plan";
import type { PlanDraft } from "../approval/registry";
import { BuiltInToolNames } from "../builtIn";
import { getStringArg } from "../parseArgs";
import { refuseCapabilityFiles, refuseEditOutside } from "../policies/realPath";
import { answer, explained, paramsOf, wrong } from "./database";
import { budgetOf } from "./readBudget";

const store = () => DatasetStore.getInstance();
const item = (name: string, content: string, view?: DataView): ContextItem => ({
  name,
  description: "",
  content,
  ...(view && { view }),
});

const plain = (s: string) => s.replace(/\*\*|`/g, "");
/** What the user has to know about a dataset before its numbers are believed. */
const issuesOf = (set: Dataset) => [
  ...(set.partial ? [`NOT complete: ${set.partial}.`] : []),
  ...set.issues,
];
const schemaText = (set: Dataset) =>
  [
    plain(sourceLine(set)),
    "Columns:",
    ...set.columns.map(
      (c) =>
        `  ${c.name}: ${c.type}${c.missing > 0 ? `, ${many(c.missing)} missing` : ""}${c.other > 0 ? `, ${many(c.other)} not of the type` : ""}`,
    ),
    ...(issuesOf(set).length > 0
      ? ["Noticed:", ...issuesOf(set).map((i) => `  - ${i}`)]
      : []),
  ].join("\n");

/** Data files of the workspace, by name; not looked into. */
async function files(ide: IDE): Promise<string[]> {
  const ends = Object.keys(FORMATS).filter((e) => e !== ".json");
  const found = await Promise.all(
    [...ends, ".db", ".sqlite", ".sqlite3"].map((e) =>
      ide.getFileResults(`**/*${e}`, 20).catch(() => []),
    ),
  );
  return found.flat().slice(0, 40);
}

export const dataInspectImpl: ToolImpl = (args, extras) =>
  explained(async () => {
    if (!args.source) {
      const sets = store().list();
      const [found, connections] = await Promise.all([
        files(extras.ide),
        DatabaseManager.getInstance().list(extras.ide),
      ]);
      return [
        item(
          "Data",
          [
            sets.length > 0
              ? `Datasets:\n${sets.map((s) => `- ${plain(sourceLine(s))}`).join("\n")}`
              : "No datasets yet.",
            ...(found.length > 0
              ? [`Data files:\n${found.map((f) => `- ${f}`).join("\n")}`]
              : ["No CSV, TSV, JSONL or SQLite files in the workspace."]),
            ...(connections.length > 0
              ? [
                  `Database connections: ${connections.map((c) => `${c.name} (${c.status.replace("-", " ")})`).join(", ")}`,
                ]
              : []),
          ].join("\n"),
        ),
      ];
    }
    const source = String(args.source);
    const { toolCallId } = extras;
    const own = args.delimiter || args.encoding || args.header !== undefined;
    const set = own
      ? await store().fromFile(extras.ide, fileOf(source), {
          delimiter: args.delimiter === "\\t" ? "\t" : args.delimiter,
          encoding: args.encoding,
          header: args.header,
          toolCallId,
        })
      : await store().resolve(extras.ide, source, toolCallId);
    const mode = args.mode ?? "schema";
    const names = args.columns?.length ? (args.columns as string[]) : undefined;
    if (mode === "preview") {
      const list = names
        ? names.map((n) => `"${n.replace(/"/g, '""')}"`).join(", ")
        : "*";
      const r = await store().select(
        `SELECT ${list} FROM "${set.name}"`,
        undefined,
        { limit: 20, toolCallId },
      );
      return [
        answer(
          {
            title: set.name,
            from: set.name,
            columns: r.columns,
            rows: r.rows,
            offset: 0,
            total: r.total,
            more: r.total > r.rows.length,
            ms: r.ms,
            notes: issuesOf(set),
            // of chosen columns only these rows are at hand
            ...(!names && { set }),
          },
          extras,
        ),
      ];
    }
    if (mode === "profile") {
      const { columns, rows, notes } = await summaryOf(set, names, toolCallId);
      const body = rowsText(columns, rows, budgetOf(extras).result * 0.8);
      return [
        item(
          `${set.name}: profile`,
          [
            plain(sourceLine(set)),
            body.text,
            ...(body.shown < rows.length
              ? [
                  `[${rows.length - body.shown} more columns: name them in columns]`,
                ]
              : []),
            ...notes,
            ...issuesOf(set),
          ].join("\n"),
          {
            kind: "table",
            title: `Profile of ${set.name}`,
            from: set.name,
            columns,
            rows,
            shown: `${rows.length} columns over ${many(set.rows)} rows`,
            notes: [...notes, ...issuesOf(set)],
          },
        ),
      ];
    }
    return [item(set.name, schemaText(set))];
  });

/** Key figures of each column. */
async function summaryOf(set: Dataset, names?: string[], toolCallId?: string) {
  const p = await profile(set, names, toolCallId);
  const columns = [
    "column",
    "type",
    "missing",
    "different",
    "min",
    "max",
    "mean",
    "median",
    "sd",
    "most frequent",
    "examples",
  ].map((name) => ({ name }));
  const rows = p.map((c) => {
    const hide = isPrivate(c.column.name);
    const t = (v: unknown) => cellText(v as any).slice(0, 40);
    return [
      c.column.name,
      c.column.type + (c.odd ? ` (also: ${c.odd.map(t).join(", ")})` : ""),
      c.column.missing,
      c.different,
      ...[c.low, c.high, c.mean, c.median, c.sd].map((v) =>
        v === undefined ? null : hide ? "[hidden]" : v,
      ),
      hide || !c.top ? null : `${t(c.top.value)} × ${c.top.n}`,
      hide ? "[hidden]" : c.examples.map(t).join(", "),
    ];
  });
  const left = (names?.length ?? set.columns.length) - p.length;
  return {
    columns,
    // an empty cell says that there is no such value; NULL would be one
    rows: rows.map((r) => r.map((v) => v ?? "–")),
    notes:
      left > 0
        ? [`${left} more columns are not in it: name them in columns.`]
        : [],
  };
}

/** The file behind the name of a dataset. */
function fileOf(source: string): string {
  const set = store().get(source);
  return set?.origin.kind === "file" ? set.origin.path : source;
}

export const dataQueryImpl: ToolImpl = (args, extras) =>
  explained(async () => {
    const { toolCallId, ide } = extras;
    const notes: string[] = [];
    for (const [as, from] of Object.entries(args.sources ?? {})) {
      if (typeof from !== "string")
        throw wrong(
          `sources.${as} is not the name of a file, dataset or table. For example {"${as}": "data/sales.csv"}.`,
        );
      const known = store().get(as);
      const set = await store().resolve(ide, from, toolCallId);
      if (set.name === as.toLowerCase()) continue;
      if (set.origin.kind === "file") {
        const again = await store().fromFile(ide, set.origin.path, {
          as,
          toolCallId,
        });
        if (again.name !== as.toLowerCase())
          throw wrong(
            `The name ${as} is taken${known ? "" : " or no name for a table"}; the file is called ${again.name} in the SQL.`,
          );
      } else await store().derive(as, `SELECT * FROM "${set.name}"`, undefined);
    }
    const sql = getStringArg(args, "sql");
    const params = paramsOf(args.params);
    if (args.save_as) {
      const set = await store().derive(
        String(args.save_as),
        sql,
        params,
        toolCallId,
      );
      const r = await store().select(`SELECT * FROM "${set.name}"`, undefined, {
        limit: 5,
      });
      const first = answer(
        {
          title: set.name,
          from: set.name,
          columns: r.columns,
          rows: r.rows,
          offset: 0,
          total: r.total,
          more: false,
          ms: r.ms,
          sql,
          notes: issuesOf(set),
          set,
        },
        extras,
      );
      return [
        {
          ...first,
          content: `Kept as the dataset ${set.name}: ${many(set.rows)} rows. The first rows:\n${first.content}`,
        },
      ];
    }
    const limit = Math.min(1000, Math.max(1, Number(args.limit ?? 50)));
    const offset = Math.max(0, Number(args.offset ?? 0));
    const r = await store().select(sql, params, { limit, offset, toolCallId });
    for (const n of r.from) {
      const p = store().get(n)?.partial;
      if (p) notes.push(`${n} is not complete: ${p}.`);
    }
    return [
      answer(
        {
          title: "Query over datasets",
          from: r.from.join(", ") || "no dataset",
          columns: r.columns,
          rows: r.rows,
          offset,
          total: r.total,
          more: offset + r.rows.length < r.total,
          ms: r.ms,
          sql,
          notes,
          result: { kind: "derived", sql, from: r.from },
        },
        extras,
      ),
    ];
  });

export const dataAnalyzeImpl: ToolImpl = (args, extras) =>
  explained(async () => {
    const { toolCallId } = extras;
    const set = await store().resolve(
      extras.ide,
      getStringArg(args, "source"),
      toolCallId,
    );
    const r = await analyze(set, { ...args, toolCallId });
    const { rows, hidden } = withoutPrivate(r.columns, r.rows);
    const { text, shown } = rowsText(
      r.columns,
      rows,
      budgetOf(extras).result * 0.8,
    );
    const left = (r.left ?? 0) + rows.length - shown;
    const kept =
      rows.length > 1
        ? store().remember({
            origin: {
              kind: "derived",
              // no SQL that one could run again: the call is the recipe
              sql: `-- data_analyze ${JSON.stringify(args)}`,
              from: [set.name],
            },
            columns: r.columns,
            rows,
            ...((r.left ?? 0) > 0 && {
              partial: `${many(r.left!)} rows of the analysis were left out`,
            }),
          })
        : undefined;
    const notes = [
      ...r.notes,
      ...(hidden.length > 0
        ? [`The values of ${hidden.join(", ")} are not shown.`]
        : []),
    ];
    return [
      item(
        r.title,
        [
          `${r.title} (${many(set.rows)} rows)${kept ? `, kept as ${kept.name}` : ""}`,
          ...(r.facts ?? []),
          ...(rows.length > 0 ? [text] : []),
          ...(left > 0 ? [`[${many(left)} more are not shown]`] : []),
          `How: ${r.how}`,
          ...notes,
        ].join("\n"),
        {
          kind: "table",
          title: r.title,
          from: set.name,
          columns: r.columns.map((c, i) => ({
            ...c,
            numeric: isNumeric(
              undefined,
              rows.map((x) => x[i]),
            ),
          })),
          rows: viewRows(rows),
          ...(kept && { data: { ...kept, rows: rows.length } }),
          shown: r.facts?.join("; ") ?? `${rows.length} rows`,
          ...((r.left ?? 0) > 0 && { more: true }),
          notes: [...notes, r.how],
        },
      ),
    ];
  });

export const dataChartImpl: ToolImpl = (args, extras) =>
  explained(async () => {
    const set = await sourceOf(args, extras);
    for (const c of [args.x, args.group, ...(args.y ?? [])])
      if (typeof c === "string" && isPrivate(c))
        throw wrong(`${c} looks like a secret and is not drawn.`);
    const view = await makeChart({
      ...args,
      source: set?.name,
      ...(set && { from: fromOf(set) }),
      toolCallId: extras.toolCallId,
    } as any);
    return [
      item(
        view.title,
        [
          `${view.id}: ${view.type} chart "${view.title}", shown to the user${set?.origin.kind === "given" ? "." : ". It has:"}`,
          ...(set?.origin.kind === "given" ? [] : [chartTable(view, 25)]),
          ...(view.notes ?? []),
        ].join("\n"),
        view,
      ),
    ];
  });

/** What a chart or a table is made of; nothing for SQL, which names its datasets itself. */
async function sourceOf(
  args: any,
  { ide, toolCallId }: ToolExtras,
): Promise<Dataset | undefined> {
  const ways = [args.source, args.sql, args.data].filter(
    (v) => v !== undefined && v !== null && v !== "",
  );
  if (ways.length === 0)
    throw wrong(
      "Of what? source (a dataset, result_3, a file), sql, or data with the rows.",
    );
  if (args.data && ways.length > 1)
    throw wrong("data stands alone: leave out source and sql.");
  if (args.data) return givenSet(args.data, args.from);
  return args.sql ? undefined : store().resolve(ide, args.source, toolCallId);
}
/** Where the numbers are from, for the user: a file or a connection says more than result_3. */
const fromOf = (set: Dataset) =>
  set.origin.kind === "file"
    ? set.origin.path
    : set.origin.kind === "query"
      ? `${set.origin.connection} (${set.name})`
      : set.origin.kind === "given"
        ? `given by the agent, from ${set.origin.note}`
        : set.name;

/** Of the text for the model: enough to speak about it, the rest it need not read. */
const TABLE_TOKENS = 1200;

export const dataTableImpl: ToolImpl = (args, extras) =>
  explained(async () => {
    const { toolCallId } = extras;
    const formats = (args.formats ?? {}) as Record<string, unknown>;
    for (const f of Object.values(formats)) {
      const bad = badFormat(f);
      if (bad) throw wrong(bad);
    }
    // a query is kept, so that all of its rows can be paged through and sorted
    const set =
      (await sourceOf(args, extras)) ??
      (await store().derive("shown", args.sql, undefined, toolCallId, true));
    const given = set.origin.kind === "given";
    const base = {
      title: args.title?.trim() || (given ? "Comparison" : set.name),
      from: fromOf(set),
      ...(args.note?.trim() && { note: args.note.trim().slice(0, 300) }),
      display: true,
      notes: issuesOf(set),
    };
    const named = (n: string) => {
      const c = set.columns.find(
        (k) => k.name.toLowerCase() === n.trim().toLowerCase(),
      );
      if (c) return c.name;
      throw wrong(
        `There is no column "${n}". There are: ${set.columns.map((k) => k.name).join(", ")}.`,
      );
    };
    if (args.summary) {
      const s = await summaryOf(set, args.columns?.map(named), toolCallId);
      return [
        item(
          base.title,
          [
            `Key figures of ${set.name} are shown to the user:`,
            rowsText(s.columns, s.rows, budgetOf(extras).result * 0.5).text,
            ...s.notes,
            ...base.notes,
          ].join("\n"),
          {
            kind: "table",
            ...base,
            columns: s.columns,
            rows: s.rows,
            notes: [...s.notes, ...base.notes],
            shown: `${s.rows.length} columns over ${many(set.rows)} rows`,
          },
        ),
      ];
    }
    const names: string[] = args.columns?.length
      ? [...new Set<string>(args.columns.map(named))]
      : set.columns.map((c) => c.name);
    const by = <T>(o: Record<string, T>) =>
      new Map(Object.entries(o).map(([k, v]) => [named(k), v]));
    const labels = by((args.labels ?? {}) as Record<string, unknown>);
    const shownAs = by(formats);
    const [, column, way] =
      /^\s*(.+?)(?:\s+(asc|desc))?\s*$/i.exec(args.sort ?? "") ?? [];
    const sort = column && {
      column: named(column.replace(/^"|"$/g, "")),
      desc: way?.toLowerCase() === "desc",
    };
    const got =
      (await store().page(set, {
        columns: names,
        offset: 0,
        limit: 200,
        ...(sort && { sort }),
      })) ?? [];
    const { rows, hidden } = withoutPrivate(
      names.map((name) => ({ name })),
      got,
    );
    const kept = viewRows(rows);
    const columns = names.map((key, i) => ({
      name: String(labels.get(key) ?? "").trim() || key,
      key,
      numeric: isNumeric(
        undefined,
        got.map((r) => r[i]),
      ),
      ...(shownAs.has(key) && { format: String(shownAs.get(key)) }),
    }));
    const left = set.columns.length - names.length;
    const notes = [
      ...base.notes,
      ...(hidden.length > 0
        ? [`The values of ${hidden.join(", ")} are not shown.`]
        : []),
    ];
    const text = rowsText(
      names.map((name) => ({ name })),
      rows,
      Math.min(TABLE_TOKENS, budgetOf(extras).result * 0.5),
    );
    return [
      item(
        base.title,
        [
          `The table "${base.title}" is in the chat: ${many(set.rows)} rows, ${names.join(", ")}${left > 0 ? ` (${left} other columns are not in it)` : ""}. Do not write it out again; say what it shows.`,
          ...(given || rows.length === 0
            ? []
            : [
                `${text.shown < set.rows ? `The first ${text.shown} rows` : "Its rows"}:\n${text.text}`,
              ]),
          ...notes,
        ].join("\n"),
        {
          kind: "table",
          ...base,
          columns,
          rows: kept,
          shown: `${many(set.rows)} rows${left > 0 ? `, ${names.length} of ${set.columns.length} columns` : ""}`,
          data: { name: set.name, key: set.key, rows: set.rows },
          ...(set.rows > kept.length && { more: true }),
          ...(args.sql && { sql: maskSecrets(String(args.sql)).text }),
          notes,
        },
      ),
    ];
  });

export const dataReportImpl: ToolImpl = (args) =>
  explained(async () => {
    await store().wake((args.datasets ?? []).join(" "));
    const r = makeReport(args);
    return [
      item(
        r.title,
        `${r.id} is shown to the user, with ${r.charts.length} charts, the data problems and how to repeat it. Do not write it out again. To write it to a file: data_export source=${r.id} path=….md, if the user wants one.`,
        r,
      ),
    ];
  });

// ------------------------------------------------------------------ writing a file

export const planDataExport = (args: any, ide: IDE): Promise<PlanDraft> =>
  explained(async () => {
    const given = getStringArg(args, "path");
    const source = getStringArg(args, "source");
    const format = path.extname(given).slice(1).toLowerCase() as ExportFormat;
    if (!EXPORTS.includes(format))
      throw wrong(`path ends in ${EXPORTS.map((e) => `.${e}`).join(", ")}.`);
    const report = reportOf(source);
    if (report && format !== "md") throw wrong("A report is written as .md.");
    const set = report ? undefined : await store().resolve(ide, source);
    const { uri, path: shown, outside } = await placeInWorkspace(given, ide);
    if (outside || !uri.startsWith("file:"))
      throw wrong(`${given} is not in the workspace.`);
    await refuseEditOutside(uri, given, ide);
    refuseCapabilityFiles(uri, given);
    throwIfFileIsSecurityConcern(getCleanUriPath(uri));
    const file = fileURLToPath(uri);
    const there = await fs.promises.stat(file).catch(() => undefined);
    if (there?.isDirectory()) throw wrong(`${given} is a folder.`);
    if (there && args.overwrite !== true)
      throw new ContinueError(
        ContinueErrorReason.FileAlreadyExists,
        `${given} exists. Take another name; overwrite=true only if the user wants it replaced.`,
      );
    const isSource = store()
      .list()
      .some((s) => s.origin.kind === "file" && s.origin.path === shown);
    const hidden = set?.columns.filter((c) => isPrivate(c.name)) ?? [];
    return {
      tool: BuiltInToolNames.DataExport,
      kind: "export",
      title: there ? "Replace file" : report ? "Write report" : "Export data",
      approve: there ? "Replace file" : "Write file",
      run: {
        by: "export",
        file,
        source: report ? report.id : set!.name,
        format,
        version: set?.version ?? 0,
        ...(there && {
          replaces: createHash("sha256")
            .update(`${there.mtimeMs} ${there.size}`)
            .digest("hex")
            .slice(0, 16),
        }),
      },
      shown: {
        path: shown,
        what: report
          ? `the report "${report.title}"`
          : `${set!.name}: ${many(set!.rows)} rows, ${set!.columns.length} columns, as ${format.toUpperCase()}`,
        ...(there && { replaces: true as const }),
        effects: [
          there
            ? `Replaces ${shown} (${size(there.size)}). Its content is gone afterwards.`
            : "Writes one new file. No file is replaced.",
        ],
        effectsKnown: true,
        notes: [
          ...(isSource && there
            ? ["This is the file that the data was read from."]
            : []),
          ...(set?.partial
            ? [`The data is not complete: ${set.partial}.`]
            : []),
          ...(hidden.length > 0
            ? [
                `${hidden.map((c) => c.name).join(", ")} will be in the file as well.`,
              ]
            : []),
        ],
      },
    };
  });

export const dataExportImpl: ToolImpl = (_args, extras: ToolExtras) =>
  explained(async () => {
    const run = extras.plan?.run;
    const shown = extras.plan?.shown;
    if (run?.by !== "export" || !shown || !("path" in shown))
      throw new Error("Not run: there is no plan for this.");
    const set = store().get(run.source);
    if (set && set.version !== run.version)
      throw new Error("Not written: the dataset is another one by now.");
    const there = await fs.promises.stat(run.file).then(
      () => true,
      () => false,
    );
    if (there && !run.replaces)
      throw new ContinueError(
        ContinueErrorReason.FileAlreadyExists,
        `Not written: there is a ${shown.path} by now.`,
      );
    const bytes = await exportTo(
      run.file,
      reportOf(run.source)
        ? { report: run.source }
        : { set: set!, format: run.format as ExportFormat },
      extras.toolCallId,
    );
    return [
      item(
        path.basename(run.file),
        `Written: ${shown.path} (${size(bytes)})${set ? `, ${many(set.rows)} rows` : ""}.`,
      ),
    ];
  });
