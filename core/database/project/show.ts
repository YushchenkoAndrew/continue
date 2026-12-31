/** The mapping as text: short, with the place in the source for everything that is claimed. */
import type { IDE } from "../..";
import { many } from "../../datasets/show";
import type { Look } from "../inspect";
import { edgesOf } from "../joins";
import type { Connection } from "../manager";
import { shortTable } from "../sql";
import type { TableDetails } from "../types";
import {
  Applied,
  at,
  bestOf,
  Confidence,
  drift,
  DriftClass,
  HOUSEKEEPING,
  Mapping,
  RelationMatch,
  relations,
  rivals,
  TableMapping,
  unmentioned,
} from "./map";
import { aboutOf, usersOf } from "./usage";

export const LEGEND =
  "VERIFIED: said in the source. STRONG: several signs agree. INFERRED: likely, not confirmed. CONFLICT: source and database say different things. UNKNOWN: nothing found.";

const own = (t: TableMapping) => !HOUSEKEEPING.test(t.table.name);

function base(map: Mapping): string[] {
  const p = map.project;
  return [
    `Source: ${p.technologies.length > 0 ? p.technologies.join(", ") : "no ORM, migration or SQL file was found"}; ${many(p.models.length)} models, ${many(p.expected.length)} tables in migrations or SQL files, ${many(p.read)} files read.`,
    ...p.gaps.map((g) => `Not looked at: ${g}`),
  ];
}

const problems = (t: TableMapping) =>
  t.models
    .filter((m) => !m.model.deprecated && m.confidence !== "INFERRED")
    .flatMap((m) => m.fields.filter((f) => f.problem));

function line(t: TableMapping): string {
  const m = bestOf(t);
  const others = t.models.filter((x) => x !== m);
  const bad = problems(t).length;
  const what = m
    ? `${m.model.name} (${m.model.technology}, ${at(m.model)})`
    : t.types[0]
      ? `${t.types[0].name} (type, ${at(t.types[0])})`
      : t.uses[0]
        ? `no model; SQL in ${[...new Set(t.uses.map((u) => u.file))].slice(0, 2).join(", ")}`
        : t.expected
          ? `no model; made in ${at(t.expected)}`
          : "nothing found";
  return `${shortTable(t.table)} ↔ ${what} ${t.confidence}${bad > 0 ? `, ${bad} ${bad === 1 ? "column differs" : "columns differ"}` : ""}${others.length > 0 ? `; also ${others.map((o) => `${o.model.name}${o.model.deprecated ? " (deprecated)" : ""} (${at(o.model)})`).join(", ")}` : ""}`;
}

export function mapText(map: Mapping, only?: TableMapping): string {
  const list = only
    ? [only]
    : map.tables.filter((t) => t.table.kind !== "view" && own(t));
  const columns = only ? columnLines(only) : [];
  return [
    ...base(map),
    "",
    ...list.map(line),
    ...(only ? ["", ...evidence(only), "Columns:", ...columns] : []),
    ...(!only && map.lost.length > 0
      ? [
          "",
          "Models without a table:",
          ...map.lost.map(
            (l) =>
              `  ${l.model.name} (${at(l.model)}): ${l.model.tables.join(" or ")} is not in the database${l.model.deprecated ? "; it is marked as deprecated" : ""}${
                l.near.length > 0
                  ? `; perhaps ${l.near
                      .slice(0, 2)
                      .map((n) => shortTable(n.table))
                      .join(" or ")} [INFERRED: ${l.near[0].evidence}]`
                  : ""
              }`,
          ),
        ]
      : []),
    "",
    LEGEND,
    ...(only
      ? []
      : [
          'One table with its columns and evidence: table=…; differences: what="drift".',
        ]),
  ].join("\n");
}

const evidence = (t: TableMapping) => [
  ...t.models.map(
    (m) =>
      `${m.model.name} ${m.confidence}: ${m.evidence.join("; ")}${m.model.partial ? ` (${m.model.partial})` : ""}${m.model.deprecated ? " (deprecated)" : ""}`,
  ),
  ...t.types.map((x) => `${x.name} ${x.confidence}: ${x.evidence}`),
];

function columnLines(t: TableMapping): string[] {
  const m = bestOf(t);
  const lines = t.table.fields.map((c) => {
    const f = m?.fields.find((x) => x.column === c);
    const r = m?.model.relations.find((x) =>
      x.columns?.some((k) => k.toLowerCase() === c.name.toLowerCase()),
    );
    const said: [string, Confidence] = f
      ? [`${m!.model.name}.${f.field.name}`, f.confidence]
      : r
        ? [
            `${m!.model.name}.${r.name} → ${r.to}`,
            r.columnsBy === "declared" ? "VERIFIED" : "STRONG",
          ]
        : ["", "UNKNOWN"];
    return `  ${c.name} ${c.type}${c.key ? " primary key" : ""}${c.nullable ? "" : " not null"}${said[0] ? ` ↔ ${said[0]} ${said[1]}` : m ? " ↔ no field UNKNOWN" : ""}${f?.problem ? ` (${f.problem})` : ""}${c.comment ? ` — ${c.comment}` : ""}`;
  });
  const lost = m?.fields.filter((f) => !f.column) ?? [];
  return [
    ...lines,
    ...lost.map(
      (f) =>
        `  (missing) ${m!.model.name}.${f.field.name} CONFLICT: ${f.problem}, ${at(f.field)}`,
    ),
  ];
}

export const relationLine = (r: RelationMatch) => {
  const where = {
    both: "foreign key and application agree",
    "database only": "foreign key only",
    "application only": "application only",
    conflict: "they disagree",
  }[r.state];
  return `${shortTable(r.from)}.${r.columns.join("+")} → ${r.to ? shortTable(r.to) : (r.relation?.to ?? "?")}${r.references.length > 0 ? `.${r.references.join("+")}` : ""}: ${where}${r.relation ? ` (${r.model!.name}.${r.relation.name}, ${at(r.relation)})` : ""} ${r.confidence}${r.note ? ` — ${r.note}` : ""}`;
};

export function relationsText(map: Mapping, only?: TableDetails): string {
  const all = relations(map, only);
  if (all.length === 0)
    return `No relation ${only ? `of ${shortTable(only)} ` : ""}was found, neither as a foreign key nor in the source.`;
  const of = (s: RelationMatch["state"], title: string) => {
    const l = all.filter((r) => r.state === s);
    return l.length > 0
      ? [`${title} (${l.length}):`, ...l.map((r) => `  ${relationLine(r)}`)]
      : [];
  };
  const many2 = map.tables.flatMap((t) =>
    t.models.flatMap((m) =>
      m.model.relations
        .filter((r) => r.through && (!only || t.table === only))
        .map(
          (r) =>
            `  ${m.model.name}.${r.name} ↔ ${r.to} over ${r.through}${map.tables.some((x) => x.table.name.toLowerCase() === r.through!.toLowerCase()) ? "" : " (there is no such table)"} (${at(r)})`,
        ),
    ),
  );
  return [
    ...base(map),
    "",
    ...of("conflict", "They disagree"),
    ...of("both", "In the database and in the application"),
    ...of(
      "application only",
      "Only in the application: the database does not enforce them",
    ),
    ...of("database only", "Only in the database: the models do not have them"),
    ...(many2.length > 0 ? ["Many to many:", ...many2] : []),
  ].join("\n");
}

/** One table: what it is, what the project calls it, what hangs on it and who works with it. */
export async function tableStory(
  map: Mapping,
  t: TableMapping,
  ide: IDE,
): Promise<string> {
  const { table } = t;
  const m = bestOf(t);
  const [about, users] = await Promise.all([
    m
      ? aboutOf(ide, m.model)
      : t.types[0]
        ? aboutOf(ide, t.types[0])
        : undefined,
    usersOf(
      ide,
      t.models.map((x) => x.model),
      t.uses,
    ),
  ]);
  const rel = relations(map, table);
  const differs = [
    ...(rivals(t) ?? []),
    ...problems(t).map((f) => `${f.field.name}: ${f.problem}`),
  ];
  return [
    `${shortTable(table)}${table.kind === "table" ? "" : ` [${table.kind}]`}: ${table.count ? `${table.count.exact ? "" : "about "}${many(table.count.n)} rows, ` : ""}${table.columns} columns${table.comment ? ` — ${table.comment}` : ""}`,
    `Project: ${line(t).split(" ↔ ").slice(1).join(" ↔ ")}`,
    ...(about ? [`The source says: ${about}`] : []),
    ...evidence(t).map((e) => `  ${e}`),
    "Columns:",
    ...columnLines(t),
    ...(rel.length > 0
      ? ["Relations:", ...rel.map((r) => `  ${relationLine(r)}`)]
      : ["Relations: none, neither in the database nor in the source"]),
    ...(table.checks.length + table.uniques.length > 0
      ? [
          "Rules:",
          ...table.uniques.map((u) => `  unique (${u.join(", ")})`),
          ...table.checks.map((c) => `  ${c}`),
        ]
      : []),
    ...(differs.length > 0
      ? ["Differences:", ...differs.map((d) => `  ${d}`)]
      : []),
    ...(users.files.length > 0
      ? [
          "Used by:",
          ...users.files.map((u) => `  ${u.file} (${u.how})`),
          ...(users.more > 0 ? [`  and ${users.more} more files`] : []),
        ]
      : [
          "Used by: no file was found that names it. That does not mean that nothing uses it.",
        ]),
    ...(users.tests.length > 0 ? [`Tests: ${users.tests.join(", ")}`] : []),
  ].join("\n");
}

/** The whole database on one page, or the part of one schema. */
export function schemaStory(
  map: Mapping,
  name: string,
  server: string,
): string {
  const tables = map.tables.filter(own);
  const real = tables.filter((t) => t.table.kind !== "view");
  const edges = edgesOf(map);
  const inbound = new Map<string, number>();
  for (const e of edges)
    if (e.from !== e.to)
      inbound.set(shortTable(e.to), (inbound.get(shortTable(e.to)) ?? 0) + 1);
  const row = (t: TableMapping) => {
    const m = bestOf(t);
    const keys = t.table.fields.filter((f) => f.key).map((f) => f.name);
    const to = [
      ...new Set(
        edges
          .filter((e) => e.from === t.table)
          .map(
            (e) =>
              `${e.columns.join("+")}→${shortTable(e.to)}${e.source.includes("no foreign key") ? "*" : ""}`,
          ),
      ),
    ];
    const link = new Set(
      edges.filter((e) => e.from === t.table).flatMap((e) => e.columns),
    );
    const rest = t.table.fields
      .filter(
        (f) =>
          !f.key &&
          !link.has(f.name) &&
          !/^(created|updated|deleted)_?(at|on)$/i.test(f.name),
      )
      .map((f) => f.name);
    return `${shortTable(t.table)}${t.table.count ? ` (${t.table.count.exact ? "" : "~"}${many(t.table.count.n)})` : ""}${m ? ` = ${m.model.name} ${t.confidence}` : t.types[0] ? ` = ${t.types[0].name} ${t.confidence}` : ""}: key ${keys.join("+") || "none"}${to.length > 0 ? `; ${to.join(", ")}` : ""}${rest.length > 0 ? `; ${rest.slice(0, 6).join(", ")}${rest.length > 6 ? ` +${rest.length - 6}` : ""}` : ""}`;
  };
  const central = [...inbound].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const schemas = [
    ...new Set(tables.map((t) => t.table.schema).filter(Boolean)),
  ];
  const without = real
    .filter((t) => t.confidence === "UNKNOWN")
    .map((t) => shortTable(t.table));
  const bad = real
    .filter((t) => problems(t).length > 0 || t.confidence === "CONFLICT")
    .map((t) => shortTable(t.table));
  return [
    `${name}: ${server}`,
    ...base(map),
    ...(schemas.length > 1 ? [`Schemas: ${schemas.join(", ")}`] : []),
    "",
    ...real
      .sort(
        (a, b) =>
          (inbound.get(shortTable(b.table)) ?? 0) -
            (inbound.get(shortTable(a.table)) ?? 0) ||
          shortTable(a.table).localeCompare(shortTable(b.table)),
      )
      .map(row),
    ...(tables.length > real.length
      ? [
          `Views: ${tables
            .filter((t) => t.table.kind === "view")
            .map((t) => shortTable(t.table))
            .join(", ")}`,
        ]
      : []),
    "",
    ...(central.length > 0
      ? [
          `Most others lead to: ${central.map(([t, n]) => `${t} (${n})`).join(", ")}`,
        ]
      : []),
    ...(edges.some((e) => e.source.includes("no foreign key"))
      ? [
          "* a relation of the application; the database has no foreign key for it",
        ]
      : []),
    ...(without.length > 0
      ? [`Without anything in the source: ${without.join(", ")}`]
      : []),
    ...(bad.length > 0
      ? [`Source and database differ in: ${bad.join(", ")} (what="drift")`]
      : []),
    ...(map.lost.length > 0
      ? [
          `Models without a table: ${map.lost.map((l) => l.model.name).join(", ")}`,
        ]
      : []),
  ].join("\n");
}

const ORDER: DriftClass[] = [
  "Confirmed difference",
  "Application mapping difference",
  "Possibly outdated migration",
  "Unknown",
];

export function driftText(
  map: Mapping,
  applied: Applied,
  only?: TableDetails,
): string {
  const { found, pending, unknownApplied } = drift(map, applied);
  const name = only && shortTable(only).toLowerCase();
  const list = name
    ? found.filter((f) =>
        new RegExp(
          `(^|[^\\w])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\w]|$)`,
          "i",
        ).test(f.what.toLowerCase()),
      )
    : found;
  const said = [...applied].map(
    ([t, ids]) => `${t}: ${many(ids.size)} were run on this database`,
  );
  return [
    ...base(map),
    ...(said.length > 0 ? [`Migrations: ${said.join("; ")}.`] : []),
    ...(unknownApplied.length > 0
      ? [
          `Which ${unknownApplied.join(", ")} migrations were run is not known: the database has no table of them that is known here.`,
        ]
      : []),
    ...(pending.length > 0
      ? [
          `Not run on this database (${pending.length}):`,
          ...pending.slice(0, 20).map((p) => `  ${p.file}`),
        ]
      : []),
    "",
    ...(list.length === 0
      ? [
          map.project.models.length + map.project.expected.length === 0
            ? "There is nothing in the source to compare with. That is not the same as no difference."
            : "No difference was found in what was read.",
        ]
      : ORDER.flatMap((c) => {
          const l = list.filter((f) => f.class === c);
          return l.length === 0
            ? []
            : [
                `${c} (${l.length}):`,
                ...l.map(
                  (f) =>
                    `  - ${f.what}${f.source ? ` [${f.source}]` : ""}${f.note ? `. ${f.note[0].toUpperCase()}${f.note.slice(1)}` : ""}`,
                ),
              ];
        })),
    "",
    "Only read, nothing was changed. Which side is right, the source or the database, is not said by this.",
  ].join("\n");
}

export function unmappedText(map: Mapping): string {
  const tables = map.tables.filter(
    (t) => t.table.kind === "table" && own(t) && t.models.length === 0,
  );
  const columns = map.tables.flatMap((t) => {
    const m = bestOf(t);
    return m &&
      m.confidence !== "INFERRED" &&
      m.model.fields.length > 0 &&
      m.extra.length > 0
      ? [
          `  ${shortTable(t.table)}: ${m.extra.map((c) => c.name).join(", ")} (not in ${m.model.name}${m.model.partial ? `; ${m.model.partial}` : ""})`,
        ]
      : [];
  });
  return [
    ...base(map),
    "",
    ...(tables.length > 0
      ? ["Tables without a model:", ...tables.map((t) => `  ${line(t)}`)]
      : ["Every table has a model."]),
    ...(columns.length > 0 ? ["Columns without a field:", ...columns] : []),
    ...(map.lost.length > 0
      ? [
          "Models without a table:",
          ...map.lost.map((l) => `  ${l.model.name} (${at(l.model)})`),
        ]
      : []),
  ].join("\n");
}

/** A guess about tables that nothing seems to use, with what speaks for and against it. */
export async function unusedText(
  c: Connection,
  map: Mapping,
  look: Look,
): Promise<string> {
  const list = unmentioned(map);
  const stats = new Map<string, { scans: number; writes: number }>();
  let since = "";
  if (c.profile.kind === "postgres") {
    const rows = await look(
      "SELECT schemaname || '.' || relname, coalesce(seq_scan,0) + coalesce(idx_scan,0), n_tup_ins + n_tup_upd + n_tup_del FROM pg_stat_user_tables",
    ).catch(() => []);
    rows.forEach((r) =>
      stats.set(String(r[0]), { scans: Number(r[1]), writes: Number(r[2]) }),
    );
    const [r] = await look(
      "SELECT coalesce(stats_reset::date::text, '') FROM pg_stat_database WHERE datname = current_database()",
    ).catch(() => []);
    since = String(r?.[0] ?? "");
  }
  const row = (t: TableMapping) => {
    const s = stats.get(`${t.table.schema}.${t.table.name}`);
    const signs = [
      ...(s
        ? [
            `the server counts ${many(s.scans)} reads and ${many(s.writes)} changed rows${since ? ` since ${since}` : " since its statistics began"}`,
          ]
        : []),
      ...(t.table.referencedBy.length > 0
        ? [
            `${[...new Set(t.table.referencedBy.map((k) => shortTable(k.from)))].join(", ")} point to it, which speaks against it`,
          ]
        : []),
      ...(t.expected ? [`made in ${at(t.expected)}`] : []),
      ...(t.table.count?.n === 0
        ? ["it is empty"]
        : t.table.count
          ? [`${many(t.table.count.n)} rows`]
          : []),
    ];
    return `  ${shortTable(t.table)}: ${signs.join("; ") || "nothing more is known"}`;
  };
  return [
    ...base(map),
    "",
    ...(list.length > 0
      ? [
          "Tables that the source does not name. Perhaps they are not used, which this cannot prove:",
          ...list.map(row),
        ]
      : ["The source names every table."]),
    "",
    `A table can be used by another program, a report, a trigger, or SQL that is put together while the program runs.${c.profile.kind === "sqlite" ? " SQLite keeps no statistics on what was read." : ""} Do not call a table unused or drop it for this reason alone.`,
  ].join("\n");
}
