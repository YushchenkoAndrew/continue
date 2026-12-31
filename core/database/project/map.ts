/**
 * Which model of the project stands for which table of the database, how sure that is, and where the
 * two say different things. Everything here is computed from what was read; nothing is guessed
 * without being called a guess.
 */
import { shortTable } from "../sql";
import type {
  DatabaseKind,
  ForeignKey,
  TableColumn,
  TableDetails,
} from "../types";
import { plural, singular, snake } from "./text";
import type {
  ColumnSpec,
  ExpectedTable,
  PlainType,
  Place,
  ProjectField,
  ProjectModel,
  ProjectRelation,
  ProjectSchema,
  TableUse,
} from "./types";

export type Confidence =
  "VERIFIED" | "STRONG" | "INFERRED" | "UNKNOWN" | "CONFLICT";

export interface FieldMatch {
  field: ProjectField;
  column?: TableColumn;
  confidence: Confidence;
  /** What does not fit. */
  problem?: string;
}
export interface ModelMatch {
  model: ProjectModel;
  confidence: Confidence;
  evidence: string[];
  fields: FieldMatch[];
  /** Columns that the model has no field for. */
  extra: TableColumn[];
}
export interface TableMapping {
  table: TableDetails;
  models: ModelMatch[];
  confidence: Confidence;
  /** As migrations or SQL files make it. */
  expected?: ExpectedTable;
  /** SQL in the source that names it. */
  uses: TableUse[];
  types: (PlainType & { evidence: string; confidence: Confidence })[];
}
export interface LostModel {
  model: ProjectModel;
  /** Tables that could be it under another name. */
  near: { table: TableDetails; evidence: string }[];
}
export interface Mapping {
  kind: DatabaseKind;
  tables: TableMapping[];
  lost: LostModel[];
  project: ProjectSchema;
}

const low = (s: string) => s.toLowerCase();
/** order_id, orderId and OrderID are one name. */
const plain = (s: string) => low(s).replace(/[_\s-]/g, "");
export const at = (p: Place) => `${p.file}:${p.line}`;

type Family =
  | "number"
  | "integer"
  | "text"
  | "boolean"
  | "date"
  | "time"
  | "uuid"
  | "json"
  | "bytes"
  | "array";
export function family(type: string | undefined): Family | undefined {
  if (!type) return undefined;
  const t = low(type)
    .replace(/\(.*?\)/g, "")
    .trim();
  if (/\[\]$|^array/.test(t)) return "array";
  if (/^(number)$/.test(t)) return "number";
  if (
    /^(small|big|medium|tiny)?(int|integer|serial)\w*$|^int\d*$|^long$/.test(t)
  )
    return "integer";
  if (/^(numeric|decimal|real|float\d*|double( precision)?|money)$/.test(t))
    return "number";
  if (/^(bool|boolean)$/.test(t)) return "boolean";
  if (/^uuid(v\d)?$/.test(t)) return "uuid";
  if (/^jsonb?$/.test(t)) return "json";
  if (/^(bytea|blob|bytes|binary|varbinary|largebinary)$/.test(t))
    return "bytes";
  if (/^(date|dateonly)$/.test(t) || /^(timestamp|datetime)/.test(t))
    return "date";
  if (/^time\b/.test(t)) return "time";
  if (
    /^(character varying|varchar\w*|character|char|bpchar|text|string|citext|unicode|unicodetext|(tiny|medium|long)text|nvarchar|clob)$/.test(
      t,
    )
  )
    return "text";
  // an enum, a type of its own: nothing can be said
  return undefined;
}
/** Whether a value of the one fits into the other. SQLite puts most of them into three. */
function fits(a: Family, b: Family, kind: DatabaseKind): boolean {
  if (a === b) return true;
  const both = (x: Family, y: Family) =>
    (a === x && b === y) || (a === y && b === x);
  if (both("number", "integer")) return true;
  if (kind === "postgres") return false;
  const loose = (x: Family) =>
    x === "boolean"
      ? ["integer", "number"]
      : ["date", "time", "uuid", "json", "array"].includes(x)
        ? ["text", "integer", "number", "bytes"]
        : [x];
  return (
    loose(a).includes(b) ||
    loose(b).includes(a) ||
    (loose(a).length > 1 && loose(b).length > 1)
  );
}

const USUAL = new Set([
  "id",
  "name",
  "createdat",
  "updatedat",
  "deletedat",
  "createdon",
  "updatedon",
]);

function fieldsOf(
  m: ProjectModel,
  t: TableDetails,
  kind: DatabaseKind,
  sure: boolean,
): Pick<ModelMatch, "fields" | "extra"> {
  const exact = new Map(t.fields.map((c) => [low(c.name), c]));
  const loose = new Map(t.fields.map((c) => [plain(c.name), c]));
  const used = new Set<TableColumn>();
  const fields = m.fields.map((field): FieldMatch => {
    const byName = exact.get(low(field.column));
    // a strategy for names that was not seen makes order_id of orderId
    const column =
      byName ??
      (field.columnBy === "rule" ? loose.get(plain(field.column)) : undefined);
    if (!column)
      return {
        field,
        confidence: "CONFLICT",
        problem: `${shortTable(t)} has no column ${field.column}`,
      };
    used.add(column);
    const [a, b] = [family(field.type), family(column.type)];
    if (a && b && !fits(a, b, kind))
      return {
        field,
        column,
        confidence: "CONFLICT",
        problem: `${field.type} in the source, ${column.type} in the database`,
      };
    return {
      field,
      column,
      confidence: !sure
        ? "INFERRED"
        : byName && field.columnBy === "declared"
          ? "VERIFIED"
          : byName
            ? "STRONG"
            : "INFERRED",
    };
  });
  // the key of a relation is a column too
  for (const r of m.relations)
    for (const c of r.columns ?? []) {
      const column =
        exact.get(low(c)) ??
        (r.columnsBy === "rule" ? loose.get(plain(c)) : undefined);
      if (column) used.add(column);
    }
  return { fields, extra: t.fields.filter((c) => !used.has(c)) };
}

const share = (f: FieldMatch[]) =>
  f.length === 0 ? undefined : f.filter((x) => x.column).length / f.length;

/** Columns of this table that the model has fields for, without those that every table has. */
function telling(m: ProjectModel, t: TableDetails) {
  const own = m.fields.map((f) => plain(f.column)).filter((n) => !USUAL.has(n));
  const has = new Set(t.fields.map((c) => plain(c.name)));
  return { of: own.length, there: own.filter((n) => has.has(n)) };
}

const CODE_NAMES = (table: string) => {
  const s = singular(table);
  return new Set([plain(table), plain(s), plain(plural(s))]);
};

export function mapProject(
  project: ProjectSchema,
  tables: TableDetails[],
  kind: DatabaseKind,
  types: PlainType[] = [],
): Mapping {
  const byName = new Map<string, TableDetails[]>();
  for (const t of tables)
    byName.set(low(t.name), [...(byName.get(low(t.name)) ?? []), t]);
  const maps = new Map<TableDetails, TableMapping>(
    tables.map((table) => [
      table,
      { table, models: [], confidence: "UNKNOWN", uses: [], types: [] },
    ]),
  );
  const lost: LostModel[] = [];

  const add = (
    m: ProjectModel,
    t: TableDetails,
    confidence: Confidence,
    evidence: string[],
    f: Pick<ModelMatch, "fields" | "extra">,
  ) => maps.get(t)!.models.push({ model: m, confidence, evidence, ...f });

  for (const m of project.models) {
    let found: TableDetails[] = [];
    let name = "";
    for (const n of m.tables) {
      name = n;
      found = byName.get(low(n)) ?? [];
      if (found.length > 0) break;
    }
    const evidence: string[] = [];
    if (m.schema)
      found = found.filter(
        (t) => !t.schema || low(t.schema) === low(m.schema!),
      );
    else if (found.length > 1) {
      const first = found.filter((t) => t.schema === "public");
      evidence.push(
        `${name} is in ${found.map((t) => t.schema).join(" and ")}; the source names no schema${first.length === 1 ? ", so public is taken" : ""}`,
      );
      if (first.length === 1) found = first;
    }
    if (found.length === 0) {
      lost.push({ model: m, near: [] });
      continue;
    }
    for (const t of found) {
      const f = fieldsOf(m, t, kind, true);
      const part = share(f.fields);
      const own = [...evidence];
      let confidence: Confidence;
      own.unshift(
        m.tableBy === "declared"
          ? `the source names the table "${name}"`
          : `"${name}" is the name ${m.technology} gives to ${m.name}`,
      );
      if (part !== undefined)
        own.push(
          `${f.fields.filter((x) => x.column).length} of ${f.fields.length} fields have their column`,
        );
      if (part !== undefined && part < 0.5 && f.fields.length > 2)
        confidence = "CONFLICT";
      else if (m.tableBy === "declared")
        confidence = found.length > 1 ? "INFERRED" : "VERIFIED";
      else if (
        part !== undefined &&
        part >= 0.6 &&
        telling(m, t).there.length > 0
      )
        confidence = "STRONG";
      else {
        const keys = m.relations.flatMap((r) => r.columns ?? []);
        const agree = keys.filter((k) =>
          t.fields.some((c) => plain(c.name) === plain(k)),
        );
        const made = project.expected.find((e) => low(e.name) === low(t.name));
        if (agree.length > 0)
          own.push(
            `${agree.join(", ")} ${agree.length === 1 ? "is" : "are"} the key of its relations`,
          );
        if (made) own.push(`made in ${at(made)}`);
        confidence = agree.length > 0 || made ? "STRONG" : "INFERRED";
      }
      add(m, t, confidence, own, f);
    }
  }

  // a model whose table is not there: one with the same columns may be it under another name
  for (const l of lost) {
    const { model: m } = l;
    for (const { table, models } of maps.values()) {
      if (
        models.some(
          (x) => x.confidence === "VERIFIED" || x.confidence === "STRONG",
        )
      )
        continue;
      const { of, there } = telling(m, table);
      if (there.length >= 2 && there.length / of >= 0.6)
        l.near.push({
          table,
          evidence: `${there.length} of its ${of} telling fields have a column there`,
        });
    }
    l.near.sort(
      (a, b) =>
        telling(m, b.table).there.length - telling(m, a.table).there.length,
    );
    // where the source says no name at all, that is the best there is; where it says one, it is a difference
    if (l.near.length === 1 && m.tableBy === "rule") {
      const { table, evidence } = l.near[0];
      add(
        m,
        table,
        "INFERRED",
        [`no table is called ${m.tables.join(" or ")}`, evidence],
        fieldsOf(m, table, kind, false),
      );
    }
  }
  const placed = new Set(
    [...maps.values()].flatMap((t) => t.models.map((x) => x.model)),
  );

  for (const t of maps.values()) {
    t.expected = project.expected.find(
      (e) =>
        low(e.name) === low(t.table.name) &&
        (!e.schema || !t.table.schema || low(e.schema) === low(t.table.schema)),
    );
    t.uses = project.uses.filter((u) => low(u.table) === low(t.table.name));
    if (t.models.length === 0) {
      const names = CODE_NAMES(t.table.name);
      const has = new Set(t.table.fields.map((c) => plain(c.name)));
      t.types = types
        .filter((x) => names.has(plain(x.name)))
        .flatMap((x) => {
          const there = x.fields.filter((f) => has.has(plain(f)));
          const rest = x.fields.length - there.length;
          // only the name: another thing can be called like it
          if (x.fields.length > 0 && there.length < x.fields.length / 2)
            return [];
          const near = t.uses.some((u) => u.file === x.file);
          return [
            {
              ...x,
              evidence: `the name fits${x.fields.length > 0 ? `, ${there.length} of ${x.fields.length} fields are columns` : ""}${near ? `, SQL in the same file reads the table` : ""}`,
              confidence:
                near && there.length >= 2 && rest <= 1
                  ? ("STRONG" as const)
                  : ("INFERRED" as const),
            },
          ];
        })
        .slice(0, 3);
    }
    t.confidence = together(t);
  }
  return {
    kind,
    tables: [...maps.values()],
    lost: lost.filter((l) => !placed.has(l.model)),
    project,
  };
}

const RANK: Confidence[] = [
  "VERIFIED",
  "STRONG",
  "INFERRED",
  "CONFLICT",
  "UNKNOWN",
];
function together(t: TableMapping): Confidence {
  if (rivals(t)) return "CONFLICT";
  const all = [
    ...t.models
      .filter((m) => !m.model.deprecated || t.models.length === 1)
      .map((m) => m.confidence),
    ...t.types.map((x) => x.confidence),
  ];
  return RANK.find((r) => all.includes(r)) ?? "UNKNOWN";
}

/** Several models of one table that say different things of the same column. */
export function rivals(t: TableMapping): string[] | undefined {
  const all = t.models.filter(
    (m) => !m.model.deprecated && m.confidence !== "INFERRED",
  );
  if (all.length < 2) return undefined;
  const out: string[] = [];
  for (const c of t.table.fields) {
    const says = all.flatMap((m) => {
      const f = m.fields.find((x) => x.column === c);
      const fam = family(f?.field.type);
      return f && fam ? [{ m: m.model, type: f.field.type!, fam }] : [];
    });
    const other = says.find((s) => !fits(s.fam, says[0].fam, "postgres"));
    if (other)
      out.push(
        `${c.name} is ${says[0].type} in ${says[0].m.name} (${at(says[0].m)}) and ${other.type} in ${other.m.name} (${at(other.m)})`,
      );
  }
  return out.length > 0 ? out : undefined;
}

export const bestOf = (t: TableMapping): ModelMatch | undefined =>
  [...t.models].sort(
    (a, b) =>
      Number(!!a.model.deprecated) - Number(!!b.model.deprecated) ||
      RANK.indexOf(a.confidence) - RANK.indexOf(b.confidence),
  )[0];

// ------------------------------------------------------------------ relations

export interface RelationMatch {
  from: TableDetails;
  columns: string[];
  to?: TableDetails;
  references: string[];
  /** Where it is said. */
  key?: ForeignKey;
  relation?: ProjectRelation;
  model?: ProjectModel;
  state: "both" | "database only" | "application only" | "conflict";
  confidence: Confidence;
  note?: string;
}

/** The table that the other side of a relation is; some libraries name the table and not the model. */
export function targetOf(
  map: Mapping,
  model: ProjectModel,
  to: string,
): TableDetails | undefined {
  const by = map.tables.filter((t) =>
    t.models.some(
      (m) =>
        m.model.name === to &&
        m.model.technology === model.technology &&
        m.confidence !== "CONFLICT",
    ),
  );
  if (by.length > 0) return by[0].table;
  return map.tables.find(
    (t) => low(t.table.name) === low(to.split(".").at(-1)!),
  )?.table;
}

export function relations(map: Mapping, only?: TableDetails): RelationMatch[] {
  const out: RelationMatch[] = [];
  for (const t of map.tables) {
    const { table } = t;
    const used = new Set<ForeignKey>();
    const seen = new Set<string>();
    const said = t.models.some(
      (m) => m.confidence !== "INFERRED" && !m.model.deprecated,
    );
    for (const { model, confidence } of t.models) {
      if (model.deprecated) continue;
      for (const r of model.relations) {
        if (!r.columns) continue;
        const names = r.columns.map(
          (c) =>
            table.fields.find((f) => low(f.name) === low(c)) ??
            (r.columnsBy === "rule"
              ? table.fields.find((f) => plain(f.name) === plain(c))
              : undefined),
        );
        const to = targetOf(map, model, r.to);
        const base = { from: table, relation: r, model, ...(to && { to }) };
        const id = `${r.columns.map(plain).join("+")}>${to ? shortTable(to) : r.to}`;
        if (seen.has(id)) continue;
        seen.add(id);
        if (names.some((n) => !n)) {
          out.push({
            ...base,
            columns: r.columns,
            references: [],
            state: "conflict",
            confidence: r.columnsBy === "declared" ? "CONFLICT" : "UNKNOWN",
            note: `${shortTable(table)} has no column ${r.columns.join(", ")}${r.columnsBy === "rule" ? " (the name follows from a rule; the source does not say it)" : ""}`,
          });
          continue;
        }
        const columns = names.map((n) => n!.name);
        const key = table.foreignKeys.find(
          (k) =>
            k.columns.map(low).sort().join() === columns.map(low).sort().join(),
        );
        const primary =
          to?.fields
            .filter((f) => f.key)
            .sort((a, b) => a.key! - b.key!)
            .map((f) => f.name) ?? [];
        if (key) {
          used.add(key);
          const same =
            !to ||
            (key.to.name === to.name &&
              (key.to.schema ?? "") === (to.schema ?? ""));
          out.push({
            ...base,
            to:
              map.tables.find(
                (x) =>
                  x.table.name === key.to.name &&
                  x.table.schema === key.to.schema,
              )?.table ?? to,
            columns: key.columns,
            references: key.references,
            key,
            state: same ? "both" : "conflict",
            confidence: same ? "VERIFIED" : "CONFLICT",
            ...(!same && {
              note: `the source leads to ${shortTable(to!)}, the foreign key to ${shortTable(key.to)}`,
            }),
          });
        } else
          out.push({
            ...base,
            columns,
            references: primary.length === columns.length ? primary : [],
            state: "application only",
            confidence: !to
              ? "UNKNOWN"
              : confidence === "INFERRED"
                ? "INFERRED"
                : "STRONG",
            note: to
              ? "no foreign key in the database: rows can point to nothing"
              : `${r.to} has no table that is known`,
          });
      }
    }
    for (const key of table.foreignKeys)
      if (!used.has(key))
        out.push({
          from: table,
          columns: key.columns,
          references: key.references,
          key,
          state: "database only",
          confidence: "VERIFIED",
          ...((x) => x && { to: x })(
            map.tables.find(
              (x) =>
                x.table.name === key.to.name &&
                x.table.schema === key.to.schema,
            )?.table,
          ),
          ...(said && { note: "no relation in the application" }),
        });
  }
  return only ? out.filter((r) => r.from === only || r.to === only) : out;
}

// ------------------------------------------------------------------ differences

export type DriftClass =
  | "Confirmed difference"
  | "Possibly outdated migration"
  | "Application mapping difference"
  | "Unknown";
export interface Drift {
  class: DriftClass;
  what: string;
  /** Of the place in the source. */
  source?: string;
  note?: string;
}

/** Migrations that the database has run; missing where its table was not found. */
export type Applied = Map<string, Set<string>>;

export function drift(
  map: Mapping,
  applied: Applied,
): {
  found: Drift[];
  pending: { file: string; id: string }[];
  unknownApplied: string[];
} {
  const found: Drift[] = [];
  const { project } = map;
  const add = (c: DriftClass, what: string, source?: string, note?: string) =>
    found.push({
      class: c,
      what,
      ...(source && { source }),
      ...(note && { note }),
    });

  const pending = project.migrations
    .filter(
      (m) => applied.has(m.technology) && !applied.get(m.technology)!.has(m.id),
    )
    .map(({ file, id }) => ({ file, id }));
  const waits = new Set(pending.map((p) => p.file));
  const unknownApplied = [
    ...new Set(project.migrations.map((m) => m.technology)),
  ].filter((t) => !applied.has(t));
  const byPending = (e: Place | undefined) =>
    e && waits.has(e.file)
      ? `${e.file} was not run on this database`
      : undefined;
  const expected = (n: string) =>
    project.expected.find((e) => low(e.name) === low(n));

  for (const { model: m, near } of map.lost) {
    const e = m.tables.map(expected).find(Boolean);
    const why = byPending(e);
    const maybe =
      near.length > 0
        ? `perhaps it is ${near
            .slice(0, 2)
            .map((n) => `${shortTable(n.table)} (${n.evidence})`)
            .join(" or ")}`
        : undefined;
    if (m.deprecated)
      add(
        "Application mapping difference",
        `${m.name} is marked as deprecated, and its table ${m.tables[0]} does not exist`,
        at(m),
      );
    else if (m.tableBy === "declared" || e)
      add(
        "Confirmed difference",
        `Table ${m.tables[0]} of ${m.name} does not exist`,
        at(m),
        why ?? maybe,
      );
    else
      add(
        "Unknown",
        `No table was found for ${m.name}; by the rule of ${m.technology} it would be ${m.tables.join(" or ")}`,
        at(m),
        maybe,
      );
  }

  for (const t of map.tables) {
    const name = shortTable(t.table);
    for (const r of rivals(t) ?? [])
      add(
        "Application mapping difference",
        `Several models say different things of ${name}: ${r}`,
      );
    for (const m of t.models) {
      const old = m.model.deprecated;
      const guess = m.confidence === "INFERRED";
      for (const f of m.fields) {
        const e = t.expected?.columns.find(
          (c) => low(c.name) === low(f.field.column),
        );
        if (!f.column) {
          const near = similar(
            f.field.column,
            m.extra.map((c) => c.name),
          );
          const note =
            byPending(e) ??
            (near
              ? `the database has ${near}, which the model has not: renamed?`
              : undefined);
          add(
            guess || old
              ? "Unknown"
              : f.field.columnBy === "declared" ||
                  m.fields.some((x) => x.column)
                ? "Confirmed difference"
                : "Unknown",
            `${m.model.name}.${f.field.name}: ${name} has no column ${f.field.column}${old ? " (the model is deprecated)" : ""}`,
            at(f.field),
            note,
          );
        } else if (f.problem)
          add(
            guess || old ? "Unknown" : "Confirmed difference",
            `${m.model.name}.${f.field.name} ↔ ${name}.${f.column.name}: ${f.problem}`,
            at(f.field),
            byPending(e),
          );
        else if (
          f.field.nullable !== undefined &&
          f.field.nullable !== f.column.nullable &&
          !f.column.key &&
          !guess &&
          !old
        )
          add(
            "Confirmed difference",
            f.column.nullable
              ? `${name}.${f.column.name} may be NULL in the database, but not in ${m.model.name}.${f.field.name}`
              : `${name}.${f.column.name} is NOT NULL in the database, but may be missing in ${m.model.name}.${f.field.name}`,
            at(f.field),
            !f.column.nullable && f.column.default
              ? `it has the default ${f.column.default}`
              : undefined,
          );
      }
      if (!old && !guess && m.model.fields.length > 0)
        for (const c of m.extra) {
          // a column that has to be given and that the model does not know makes every insert fail
          const must = !c.nullable && !c.default && !c.generated && !c.key;
          if (m.model.partial && !must) continue;
          add(
            m.model.partial ? "Unknown" : "Application mapping difference",
            `${name}.${c.name} (${c.type}) has no field in ${m.model.name}${must ? "; it is NOT NULL without a default, so an insert through the model fails" : ""}`,
            at(m.model),
            m.model.partial,
          );
        }
    }
    const e = t.expected;
    if (e) {
      for (const c of e.columns) {
        const is = t.table.fields.find((f) => low(f.name) === low(c.name));
        const known = t.models.some((m) =>
          m.fields.some((f) => low(f.field.column) === low(c.name)),
        );
        if (!is && !known)
          add(
            byPending(c)
              ? "Confirmed difference"
              : "Possibly outdated migration",
            `${name} has no column ${c.name}, which the migrations add`,
            at(c),
            byPending(c) ??
              "neither the database nor a model has it: a later change was made without a migration, or it was not read",
          );
        else if (
          is &&
          differ(c, is, map.kind) &&
          !t.models.some((m) =>
            m.fields.some((f) => f.column === is && f.problem),
          )
        )
          add(
            "Possibly outdated migration",
            `${name}.${c.name} is ${is.type} in the database and ${c.type} in the migrations`,
            at(c),
            byPending(c),
          );
      }
      for (const f of t.table.fields)
        if (!e.columns.some((c) => low(c.name) === low(f.name))) {
          const m = t.models.find((x) => x.fields.some((y) => y.column === f));
          add(
            "Possibly outdated migration",
            `${name}.${f.name} is in the database${m ? ` and in ${m.model.name}` : ""}, but no migration that was read adds it`,
            at(e),
          );
        }
      for (const r of e.references)
        if (
          !t.table.foreignKeys.some(
            (k) =>
              k.columns.map(low).sort().join() ===
              r.columns.map(low).sort().join(),
          ) &&
          r.columns.every((c) =>
            t.table.fields.some((f) => low(f.name) === low(c)),
          )
        )
          add(
            "Confirmed difference",
            `${name}.${r.columns.join("+")} → ${r.to} is a foreign key in the migrations and none in the database`,
            at(r),
            byPending(r) ??
              (map.kind === "sqlite"
                ? "SQLite cannot add one later without making the table anew"
                : undefined),
          );
    }
  }
  for (const e of project.expected)
    if (
      !map.tables.some((t) => t.expected === e) &&
      !map.lost.some((l) => l.model.tables.some((n) => low(n) === low(e.name)))
    )
      add(
        byPending(e) ? "Confirmed difference" : "Possibly outdated migration",
        `Table ${e.name} is made by the migrations and does not exist`,
        at(e),
        byPending(e),
      );
  if (project.expected.length > 0 && project.migrations.length > 0)
    for (const t of map.tables)
      if (
        !t.expected &&
        t.table.kind === "table" &&
        !HOUSEKEEPING.test(t.table.name)
      )
        add(
          "Possibly outdated migration",
          `Table ${shortTable(t.table)} exists, but no migration that was read makes it`,
          t.models[0] && at(t.models[0].model),
        );
  for (const r of relations(map)) {
    if (r.state === "conflict" && r.confidence === "CONFLICT")
      add(
        "Confirmed difference",
        `${r.model!.name}.${r.relation!.name}: ${r.note}`,
        at(r.relation!),
      );
    else if (r.state === "application only" && r.to)
      add(
        "Application mapping difference",
        `${r.model!.name}.${r.relation!.name} (${shortTable(r.from)}.${r.columns.join("+")} → ${shortTable(r.to)}) is a relation of the application only`,
        at(r.relation!),
        r.note,
      );
  }
  return { found, pending, unknownApplied };
}

/** Tables that libraries keep for themselves. */
export const HOUSEKEEPING =
  /^(migrations?|typeorm_metadata|_prisma_migrations|knex_migrations(_lock)?|alembic_version|schema_migrations|ar_internal_metadata|django_(migrations|content_type|session|admin_log)|flyway_schema_history|__EFMigrationsHistory|SequelizeMeta|__drizzle_migrations|sqlite_\w+|spatial_ref_sys)$/i;

function differ(c: ColumnSpec, is: TableColumn, kind: DatabaseKind) {
  const [a, b] = [family(c.type), family(is.type)];
  return !!a && !!b && !fits(a, b, kind);
}

/** The one that a renamed column most likely is; nothing if several could be. */
function similar(name: string, among: string[]): string | undefined {
  const parts = (s: string) =>
    new Set(
      snake(s)
        .split("_")
        .filter((p) => p.length > 1),
    );
  const own = parts(name);
  const near = among.filter((n) => {
    if (USUAL.has(plain(n))) return false;
    const p = parts(n);
    const same = [...own].filter((x) => p.has(x) && x !== "id").length;
    return same > 0 && same >= Math.min(own.size, p.size) / 2;
  });
  return near.length === 1 ? near[0] : undefined;
}

/** Tables that nothing in the source was found for. That is not the same as not used. */
export function unmentioned(map: Mapping): TableMapping[] {
  return map.tables.filter(
    (t) =>
      t.table.kind !== "view" &&
      t.models.length === 0 &&
      t.uses.length === 0 &&
      t.types.length === 0 &&
      !HOUSEKEEPING.test(t.table.name),
  );
}
