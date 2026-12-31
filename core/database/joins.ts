/** How to get from one table to another: over foreign keys, over relations of the application, and by names if nothing else is there. */
import type { Confidence, Mapping } from "./project/map";
import { relations } from "./project/map";
import { singular } from "./project/text";
import { shortTable, written, writtenTable } from "./sql";
import type { DatabaseKind, TableDetails } from "./types";

export interface Edge {
  /** Holds the key. */
  from: TableDetails;
  columns: string[];
  to: TableDetails;
  references: string[];
  source: string;
  confidence: Confidence;
}
export interface Step {
  edge: Edge;
  /** From the table with the key to the one it leads to: one row each. The other way there can be many. */
  forward: boolean;
}
export interface JoinPaths {
  /** The shortest ones; more than one is a choice that somebody has to make. */
  paths: Step[][];
  /** Longer ones that mean something else. */
  longer: Step[][];
}

export function edgesOf(map: Mapping): Edge[] {
  const out: Edge[] = [];
  for (const r of relations(map)) {
    if (!r.to || r.references.length === 0 || r.state === "conflict") continue;
    const model = r.relation && `${r.model!.name}.${r.relation.name}`;
    out.push({
      from: r.from,
      columns: r.columns,
      to: r.to,
      references: r.references,
      source: r.key
        ? model
          ? `foreign key, ${model}`
          : "foreign key"
        : `${model} in the application, no foreign key`,
      confidence: r.confidence,
    });
  }
  return out;
}

/** `product_id` and the table `products`, where nobody says that they belong together. */
export function guessedEdges(tables: TableDetails[], known: Edge[]): Edge[] {
  const out: Edge[] = [];
  const has = new Set(
    known.flatMap((e) =>
      e.columns.length === 1
        ? [`${shortTable(e.from)}.${e.columns[0]}`.toLowerCase()]
        : [],
    ),
  );
  for (const from of tables)
    for (const f of from.fields) {
      const base = /^(.+?)_?id$/i.exec(f.name)?.[1]?.toLowerCase();
      if (!base || has.has(`${shortTable(from)}.${f.name}`.toLowerCase()))
        continue;
      const to = tables.filter((t) => {
        const n = singular(t.name.toLowerCase());
        const key = t.fields.filter((x) => x.key);
        return (
          t !== from &&
          t.kind !== "view" &&
          key.length === 1 &&
          (n === base || n.endsWith(`_${base}`))
        );
      });
      if (to.length === 1)
        out.push({
          from,
          columns: [f.name],
          to: to[0],
          references: [to[0].fields.find((x) => x.key)!.name],
          source: "only the names fit",
          confidence: "INFERRED",
        });
    }
  return out;
}

const MOST_STEPS = 6;
const MOST_PATHS = 8;

export function joinPaths(
  edges: Edge[],
  from: TableDetails,
  to: TableDetails,
): JoinPaths {
  const next = new Map<TableDetails, Step[]>();
  const put = (t: TableDetails, s: Step) =>
    next.set(t, [...(next.get(t) ?? []), s]);
  for (const edge of edges) {
    put(edge.from, { edge, forward: true });
    put(edge.to, { edge, forward: false });
  }
  if (from === to)
    return {
      paths: (next.get(from) ?? [])
        .filter((s) => s.edge.from === s.edge.to && s.forward)
        .map((s) => [s]),
      longer: [],
    };
  const end = (s: Step) => (s.forward ? s.edge.to : s.edge.from);
  const paths: Step[][] = [];
  const longer: Step[][] = [];
  let level: { at: TableDetails; steps: Step[]; seen: TableDetails[] }[] = [
    { at: from, steps: [], seen: [from] },
  ];
  for (let n = 1; n <= MOST_STEPS && level.length > 0; n++) {
    const found: Step[][] = [];
    const on: typeof level = [];
    for (const l of level)
      for (const s of next.get(l.at) ?? []) {
        const at = end(s);
        if (l.seen.includes(at)) continue;
        const steps = [...l.steps, s];
        if (at === to) found.push(steps);
        else if (on.length < 5000)
          on.push({ at, steps, seen: [...l.seen, at] });
      }
    if (paths.length === 0) paths.push(...found);
    else {
      longer.push(...found);
      break;
    }
    level = on;
  }
  // over a table that many point to (a country, a tenant) two rows meet that have nothing to do with each other
  return { paths: paths.slice(0, MOST_PATHS), longer: longer.slice(0, 3) };
}

/** Goes from a row up to a shared one and down again: rows meet that only share something. */
export const isDetour = (p: Step[]) =>
  p.some((s, i) => i > 0 && !s.forward && p[i - 1].forward);

export const onText = (s: Step, db: DatabaseKind) =>
  s.edge.columns
    .map(
      (c, i) =>
        `${writtenTable(s.edge.from, db)}.${written(c, db)} = ${writtenTable(s.edge.to, db)}.${written(s.edge.references[i], db)}`,
    )
    .join(" AND ");

export function pathText(p: Step[]): string {
  const first = p[0].forward ? p[0].edge.from : p[0].edge.to;
  return [
    shortTable(first),
    ...p.map((s) => shortTable(s.forward ? s.edge.to : s.edge.from)),
  ].join(" → ");
}

const RANK: Confidence[] = [
  "VERIFIED",
  "STRONG",
  "INFERRED",
  "CONFLICT",
  "UNKNOWN",
];
export const weakest = (p: Step[]) =>
  p
    .map((s) => s.edge.confidence)
    .sort((a, b) => RANK.indexOf(b) - RANK.indexOf(a))[0];

export function joinText(
  map: Mapping,
  from: TableDetails,
  to: TableDetails,
): string {
  const known = edgesOf(map);
  let { paths, longer } = joinPaths(known, from, to);
  const guessed = paths.length === 0;
  if (guessed)
    ({ paths, longer } = joinPaths(
      [
        ...known,
        ...guessedEdges(
          map.tables.map((t) => t.table),
          known,
        ),
      ],
      from,
      to,
    ));
  const [a, b] = [shortTable(from), shortTable(to)];
  if (paths.length === 0)
    return `No way from ${a} to ${b} was found: no foreign key, no relation of the application and no name of a column leads there.`;
  const lines = (p: Step[]) => [
    `${pathText(p)} [${weakest(p)}]`,
    ...p.map(
      (s) =>
        `    ${onText(s, map.kind)}   (${s.edge.source})${s.forward ? "" : ` — one row of ${shortTable(s.edge.to)} can have many of ${shortTable(s.edge.from)}`}`,
    ),
    ...(isDetour(p)
      ? [
          "    These rows only share a row in between; they do not belong to each other.",
        ]
      : []),
  ];
  return [
    ...(guessed
      ? [
          "Nothing declares this; it is only guessed from names. Check it with a query that counts rows without a partner.",
        ]
      : []),
    ...(paths.length > 1
      ? [
          `AMBIGUOUS: there are ${paths.length} ways of the same length, and they mean different things. Choose by what is asked, or ask the user:`,
          ...paths.flatMap((p, i) =>
            lines(p).map((l, k) => (k === 0 ? `  ${i + 1}. ${l}` : `  ${l}`)),
          ),
        ]
      : [`Path: ${lines(paths[0]).join("\n")}`]),
    ...(longer.length > 0
      ? [
          "Longer ways, for another question:",
          ...longer.map((p) => `  ${pathText(p)} [${weakest(p)}]`),
        ]
      : []),
    ...(paths.some((p) => p.some((s) => !s.forward))
      ? [
          "A step to many repeats the rows before it: sum and count those before the join, or with DISTINCT.",
        ]
      : []),
  ].join("\n");
}
