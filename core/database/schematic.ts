/**
 * The part of a database that one task needs, short enough to write SQL from: tables, columns, keys,
 * how they are joined, and what the project calls them.
 */
import { isTestPath } from "../util/testFile";
import { isPrivate, many } from "../datasets/show";
import type { IDE } from "..";
import { countOf, hashWord, stem, wordsIn } from "../tools/projectIndex/facts";
import {
  getProjectIndexes,
  toFileUri,
} from "../tools/projectIndex/projectIndex";
import {
  Edge,
  edgesOf,
  guessedEdges,
  isDetour,
  joinPaths,
  onText,
  pathText,
  Step,
  weakest,
} from "./joins";
import { at, bestOf, Mapping, TableMapping } from "./project/map";
import { shortTable, written, writtenTable } from "./sql";
import type { DatabaseKind, TableColumn } from "./types";

const DATE = /date|timestamp|datetime/i;
const AMOUNT =
  /(^|_)(amount|total|price|sum|revenue|cost|paid|value|quantity|qty)($|_)/i;
/** What people say, and what tables are called instead. */
const MEANS: Record<string, string[]> = {
  sale: ["order", "sale", "payment", "invoice", "transaction", "purchase"],
  revenue: ["order", "sale", "payment", "invoice", "transaction"],
  turnover: ["order", "sale", "payment", "invoice"],
  income: ["order", "sale", "payment", "invoice"],
  customer: ["customer", "client", "user", "account", "buyer"],
  client: ["customer", "client", "user", "account"],
  buyer: ["customer", "user", "account"],
  user: ["user", "account", "member", "usr"],
  purchase: ["order", "purchase"],
  bought: ["order", "purchase"],
  article: ["product", "article", "item"],
  product: ["product", "article", "sku", "prod"],
  staff: ["employee", "user"],
};
const forms = (word: string) => [stem(word.toLowerCase())];
const MEANING = new Map(
  Object.entries(MEANS).map(([k, v]) => [forms(k)[0], v.flatMap(forms)]),
);
/** Of a question, not of a table. */
const EMPTY = new Set(
  "show find list count total number many much per each group month monthly year yearly day daily week weekly last first top best most least average sum compare chart plot query sql select write table database data result give explain check whether how what which between during over under row column join by"
    .split(" ")
    .flatMap(forms),
);

export interface Chosen {
  t: TableMapping;
  why: string[];
}
export interface Selection {
  chosen: Chosen[];
  /** Only there to join the others. */
  between: TableMapping[];
  /** Words of the task that no table, column, model or file of the project has. */
  unknown: string[];
  /** Where the project uses the words of the task together with one of the tables. */
  sources: string[];
}

export async function selectFor(
  map: Mapping,
  task: string,
  ide: IDE,
): Promise<Selection> {
  const words = [...new Set(wordsIn(task))].filter((w) => !EMPTY.has(w));
  const score = new Map<TableMapping, { n: number; why: Set<string> }>();
  const hit = new Set<string>();
  /** Words that a table or a model is called by. */
  const named = new Set<string>();
  const add = (t: TableMapping, n: number, why: string, w: string) => {
    const s = score.get(t) ?? { n: 0, why: new Set() };
    s.n += n;
    s.why.add(why);
    score.set(t, s);
    hit.add(w);
  };
  const real = map.tables;
  for (const t of real) {
    const name = wordsIn(t.table.name);
    const called = [
      ...t.models.map((m) => m.model.name),
      ...t.types.map((x) => x.name),
    ];
    for (const w of words) {
      const alike = MEANING.get(w) ?? [];
      const model = called.find((c) => wordsIn(c).includes(w));
      if (name.includes(w) || model) named.add(w);
      // `order` means orders more than order_items
      if (name.includes(w))
        add(t, 6 - Math.min(2, name.length - 1), `"${w}" is in its name`, w);
      else if (model)
        add(
          t,
          6 - Math.min(2, wordsIn(model).length - 1),
          `the project calls it ${model}`,
          w,
        );
      else if (
        alike.some(
          (a) => name.includes(a) || called.some((c) => wordsIn(c).includes(a)),
        )
      )
        add(t, 3, `"${w}" can mean it`, w);
      const col =
        t.table.fields.find((f) => wordsIn(f.name).includes(w)) ??
        t.models
          .flatMap((m) => m.fields)
          .find((f) => f.column && wordsIn(f.field.name).includes(w))?.column;
      if (col && !name.includes(w))
        add(
          t,
          col.key || /_?id$/i.test(col.name) ? 1 : 3,
          `has ${col.name}`,
          w,
        );
      if (t.table.comment && wordsIn(t.table.comment).includes(w))
        add(t, 2, "its comment says so", w);
      if (
        t.table.fields.some((f) => f.comment && wordsIn(f.comment).includes(w))
      )
        add(t, 1, "a comment of a column says so", w);
    }
  }
  // a file that has the word and works with the table says what the project means by it
  const sources: string[] = [];
  const indexes = await getProjectIndexes(ide).catch(() => []);
  const missing = words.filter(
    (w) => !hit.has(w) || (MEANING.has(w) && !named.has(w)),
  );
  const models = new Set(map.project.models.map((m) => m.file));
  for (const index of indexes)
    for (const w of missing) {
      const files = [...index.facts].filter(
        ([f, x]) =>
          countOf(x.words, hashWord(w)) > 0 && !models.has(f) && !isTestPath(f),
      );
      // a word that is everywhere says nothing
      if (
        files.length === 0 ||
        files.length > Math.max(20, index.sourceFiles.length / 4)
      )
        continue;
      for (const [f, x] of files) {
        const near = real.filter(
          (t) =>
            t.uses.some((u) => u.file === f) ||
            t.models.some((m) =>
              index.importedBy.get(m.model.file)?.some((e) => e.from === f),
            ),
        );
        for (const t of near) add(t, 2, `${f} has "${w}" and uses it`, w);
        const d = x.declared.find((y) => wordsIn(y.name).includes(w));
        if (near.length > 0 && sources.length < 4) {
          const line = d?.line ?? (await lineWith(ide, toFileUri(index, f), w));
          sources.push(
            `${f}${line ? `:${line}` : ""} (${w}: ${d ? d.name : "in the text"}; ${near
              .map((t) => shortTable(t.table))
              .slice(0, 4)
              .join(", ")})`,
          );
        }
      }
    }
  const ranked = [...score].sort(
    (a, b) =>
      b[1].n - a[1].n ||
      (b[0].table.count?.n ?? 0) - (a[0].table.count?.n ?? 0),
  );
  const best = ranked[0]?.[1].n ?? 0;
  const chosen = ranked
    .filter(([, s]) => s.n >= Math.max(3, best * 0.3))
    .slice(0, 7)
    .map(([t, s]) => ({ t, why: [...s.why].slice(0, 3) }));
  return {
    chosen,
    between: [],
    unknown: words.filter((w) => !hit.has(w)),
    sources,
  };
}

async function lineWith(ide: IDE, uri: string, w: string) {
  const text = await ide.readFile(uri).catch(() => "");
  const n = text.split("\n").findIndex((l) => wordsIn(l).includes(w));
  return n < 0 ? undefined : n + 1;
}

/** Ways between the chosen tables; the tables on the way are added. */
export function connect(
  map: Mapping,
  chosen: TableMapping[],
): {
  paths: Step[][][];
  between: TableMapping[];
  alone: TableMapping[];
  guessed: boolean;
} {
  const known = edgesOf(map);
  const edges: Edge[] = [
    ...known,
    ...guessedEdges(
      map.tables.map((t) => t.table),
      known,
    ),
  ];
  const paths: Step[][][] = [];
  const between = new Set<TableMapping>();
  const alone: TableMapping[] = [];
  let guessed = false;
  const joined = chosen.slice(0, 1);
  const rest = chosen.slice(1);
  // the nearest one first, so that a path is not longer than it has to be
  while (rest.length > 0) {
    let best: { i: number; p: Step[][] } | undefined;
    rest.forEach((t, i) => {
      for (const j of [...joined, ...between]) {
        let p = joinPaths(known, j.table, t.table).paths;
        if (p.length === 0) p = joinPaths(edges, j.table, t.table).paths;
        if (
          p.length > 0 &&
          (!best ||
            p[0].length < best.p[0].length ||
            (p[0].length === best.p[0].length &&
              Number(isDetour(p[0])) < Number(isDetour(best.p[0]))))
        )
          best = { i, p };
      }
    });
    if (!best) {
      // the rest may still belong together
      joined.push(rest.shift()!);
      continue;
    }
    const [t] = rest.splice(best.i, 1);
    joined.push(t);
    paths.push(best.p);
    guessed ||= best.p[0].some((s) => s.edge.source === "only the names fit");
    for (const s of best.p[0])
      for (const x of [s.edge.from, s.edge.to]) {
        const m = map.tables.find((y) => y.table === x)!;
        if (!chosen.includes(m)) between.add(m);
      }
  }
  if (chosen.length > 1) {
    const on = new Set(paths.flat(2).flatMap((s) => [s.edge.from, s.edge.to]));
    alone.push(...chosen.filter((t) => !on.has(t.table)));
  }
  return { paths, between: [...between], alone, guessed };
}

const SHOWN = 16;
/** Keys, dates, amounts and what the task names, when there are too many. */
function columnsFor(
  t: TableMapping,
  words: string[],
): { shown: TableColumn[]; rest: string[] } {
  const all = t.table.fields;
  if (all.length <= SHOWN) return { shown: all, rest: [] };
  const keys = new Set(t.table.foreignKeys.flatMap((k) => k.columns));
  const worth = (f: TableColumn) =>
    (f.key ? 8 : 0) +
    (keys.has(f.name) ? 6 : 0) +
    (wordsIn(f.name).some((w) => words.includes(w)) ? 7 : 0) +
    (DATE.test(f.type) ? 3 : 0) +
    (AMOUNT.test(f.name) ? 3 : 0) +
    (/^(name|title|status|type|email|code)$|_(status|type)$/i.test(f.name)
      ? 2
      : 0) +
    (f.nullable ? 0 : 1);
  const best = new Set(
    [...all].sort((a, b) => worth(b) - worth(a)).slice(0, SHOWN),
  );
  return {
    shown: all.filter((f) => best.has(f)),
    rest: all.filter((f) => !best.has(f)).map((f) => f.name),
  };
}

const TYPE = (t: string) =>
  t
    .replace(/character varying/i, "varchar")
    .replace(/ without time zone/i, "")
    .replace(/timestamp with time zone/i, "timestamptz")
    .replace(/double precision/i, "double")
    .toUpperCase();

export function tableBlock(
  t: TableMapping,
  kind: DatabaseKind,
  words: string[] = [],
  indexes = true,
): string {
  const { table } = t;
  const { shown, rest } = columnsFor(t, words);
  const m = bestOf(t);
  const width = Math.min(
    28,
    Math.max(...shown.map((f) => written(f.name, kind).length)),
  );
  const single = new Set(
    table.uniques.filter((u) => u.length === 1).map((u) => u[0]),
  );
  const line = (f: TableColumn) => {
    const fk = table.foreignKeys.find(
      (k) => k.columns.length === 1 && k.columns[0] === f.name,
    );
    const field = m?.fields.find((x) => x.column === f)?.field.name;
    const rel = m?.model.relations.find(
      (r) =>
        r.columns?.length === 1 &&
        r.columns[0].toLowerCase() === f.name.toLowerCase(),
    )?.name;
    const called = field ?? rel;
    return `  ${written(f.name, kind).padEnd(width)} ${TYPE(f.type)}${f.key ? " PK" : ""}${single.has(f.name) ? " UNIQUE" : ""}${!f.key && !f.nullable ? " NOT NULL" : ""}${fk ? ` FK -> ${shortTable(fk.to)}.${fk.references[0]}` : ""}${called && called !== f.name ? ` = ${called}` : ""}${isPrivate(f.name) ? " (values are hidden)" : ""}${f.comment ? ` -- ${f.comment.slice(0, 80)}` : ""}`;
  };
  const named = m
    ? [
        `  PROJECT: ${m.model.name} [${m.confidence}]`,
        `  SOURCE: ${at(m.model)}`,
      ]
    : t.types[0]
      ? [
          `  PROJECT: ${t.types[0].name} [${t.types[0].confidence}]`,
          `  SOURCE: ${at(t.types[0])}`,
        ]
      : t.uses[0]
        ? [`  PROJECT: no model; SQL in ${at(t.uses[0])}`]
        : [];
  return [
    `TABLE ${writtenTable(table, kind)}${table.kind === "table" ? "" : ` [${table.kind}]`}${table.count ? ` (${table.count.exact ? "" : "~"}${many(table.count.n)} rows)` : ""}${table.comment ? ` -- ${table.comment.slice(0, 120)}` : ""}`,
    ...shown.map(line),
    ...(rest.length > 0
      ? [
          `  and ${rest.length} more: ${rest.slice(0, 40).join(", ")}${rest.length > 40 ? " …" : ""}`,
        ]
      : []),
    ...table.foreignKeys
      .filter((k) => k.columns.length > 1)
      .map(
        (k) =>
          `  FK (${k.columns.join(", ")}) -> ${shortTable(k.to)} (${k.references.join(", ")})`,
      ),
    ...table.uniques
      .filter((u) => u.length > 1)
      .map((u) => `  UNIQUE (${u.join(", ")})`),
    ...table.checks.slice(0, 6).map(
      (c) =>
        `  CHECK ${c
          .replace(/^CHECK\s*/i, "")
          .replace(/\s+/g, " ")
          .slice(0, 200)}`,
    ),
    ...(indexes && table.indexes.some((i) => !i.unique)
      ? [
          `  INDEX ${table.indexes
            .filter((i) => !i.unique)
            .slice(0, 6)
            .map((i) => i.columns.replace(/^btree /, ""))
            .join(", ")}`,
        ]
      : []),
    ...named,
  ].join("\n");
}

const DIALECT: Record<DatabaseKind, string> = {
  postgres:
    "months: date_trunc('month', x); ILIKE ignores case; int / int is an integer; values as $1, $2",
  sqlite:
    "months: strftime('%Y-%m', x); no date_trunc, ILIKE, RIGHT types or ::casts; LIKE ignores case; int / int is an integer; values as ?",
};
export const dialectLine = (kind: DatabaseKind, server: string) =>
  `DIALECT: ${kind === "postgres" ? "PostgreSQL" : "SQLite"}${/\d+(\.\d+)*/.exec(server) ? ` ${/\d+(\.\d+)*/.exec(server)![0]}` : ""} (${DIALECT[kind]})`;

export function schematicText(o: {
  name: string;
  server: string;
  map: Mapping;
  tables: TableMapping[];
  between: TableMapping[];
  paths: Step[][][];
  alone: TableMapping[];
  words: string[];
}): string {
  const { map } = o;
  const step = (s: Step) =>
    `${onText(s, map.kind)}   [${s.edge.confidence}: ${s.edge.source}]`;
  const joins: string[] = [];
  const said = new Set<string>();
  for (const p of o.paths) {
    if (p.length > 1)
      joins.push(
        `  AMBIGUOUS, ${p.length} ways that mean different things:`,
        ...p.map(
          (x, i) =>
            `    ${i + 1}. ${pathText(x)}: ${x.map((s) => onText(s, map.kind)).join(" AND ")} [${weakest(x)}: ${x.map((s) => s.edge.source).join("; ")}]`,
        ),
      );
    else
      for (const s of p[0]) {
        const l = step(s);
        if (!said.has(l)) joins.push(`  ${l}`);
        said.add(l);
      }
    if (isDetour(p[0]))
      joins.push(`  ${pathText(p[0])}: these rows only share a row in between`);
  }
  // where two of them are joined in another way as well
  const manySides = [
    ...new Set(
      o.paths
        .flat(2)
        .map(
          (s) =>
            `${shortTable(s.edge.from)} has many rows for one of ${shortTable(s.edge.to)}`,
        ),
    ),
  ];
  return [
    `DATABASE: ${o.name}`,
    dialectLine(map.kind, o.server),
    "",
    ...o.tables.flatMap((t) => [tableBlock(t, map.kind, o.words), ""]),
    ...o.between.flatMap((t) => [
      `${tableBlock(t, map.kind, o.words, false)}\n  (only to join the others)`,
      "",
    ]),
    ...(joins.length > 0 ? ["JOIN PATHS", ...joins] : []),
    ...(manySides.length > 0
      ? [
          `  ${manySides.slice(0, 6).join("; ")}: a sum over the one side counts its rows several times after the join.`,
        ]
      : []),
    ...(o.alone.length > 0
      ? [
          `  No way was found to ${o.alone.map((t) => shortTable(t.table)).join(", ")}.`,
        ]
      : []),
  ]
    .join("\n")
    .trimEnd();
}
