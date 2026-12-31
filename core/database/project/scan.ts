/**
 * What a project says about its database: its files are chosen by the words that are in them, read
 * once, and taken together. Kept until a file changes.
 */
import { isTestPath } from "../../util/testFile";
import type { IDE } from "../..";
import { isSecurityConcern } from "../../indexing/ignore";
import { countOf, hashWord, stem } from "../../tools/projectIndex/facts";
import {
  getProjectIndexes,
  ProjectIndex,
  toFileUri,
} from "../../tools/projectIndex/projectIndex";
import { codeChanges, fold, sqlChanges, tablesIn, upOnly } from "./changes";
import { Bases, decoratedModels } from "./decorated";
import {
  djangoModels,
  drizzleModels,
  efConfiguration,
  efModels,
  Found,
  laravelModels,
  prismaModels,
  railsModels,
  sequelizeModels,
  sqlalchemyModels,
} from "./models";
import { closing, lineOf, singular, withoutComments } from "./text";
import type {
  Migration,
  ProjectSchema,
  SchemaChange,
  TableUse,
  PlainType,
} from "./types";

const MAX_FILES = 4000;
const MAX_CHARS = 400_000;
const isAside = (path: string) =>
  isTestPath(path) ||
  /(^|\/)(fixtures?|__mocks__)\/|\.stories\.\w+$/i.test(path);
const MIGRATION =
  /(^|\/)(migrations?|migrate|changelogs?)\/|(^|\/)versions\/\w+\.py$|migration/i;
const SQL_WORDS = ["select", "insert", "update", "delete", "from", "join"];
/** One of these in a file is a reason to read it. */
const WORDS = [
  "entity",
  "pg",
  "sqlite",
  "sequelize",
  "tablename",
  "model",
  "schema",
  "table",
  "record",
  "migration",
  "query",
  "sql",
  "db",
  "column",
  "typeorm",
  "relation",
].map((w) => hashWord(stem(w)));

interface FileFound {
  stamp: number;
  models: Found[];
  bases: Bases;
  sets: Map<string, string>;
  fluent: ReturnType<typeof efConfiguration>["fluent"];
  text?: string;
  changes: SchemaChange[];
  migration?: Migration;
  uses: TableUse[];
}
const files = new Map<string, FileFound>();
const kept = new Map<string, { key: string; schema: ProjectSchema }>();
export const forgetProjectSchemas = () => (files.clear(), kept.clear());

const interesting = (index: ProjectIndex, f: string) => {
  if (/\.(prisma|sql)$/.test(f)) return true;
  const words = index.facts.get(f)?.words;
  return !!words && WORDS.some((w) => countOf(words, w) > 0);
};

/** Of all folders of the workspace. */
export async function projectSchema(ide: IDE): Promise<ProjectSchema> {
  const indexes = await getProjectIndexes(ide);
  const all: ProjectSchema[] = [];
  for (const i of indexes) all.push(await ofFolder(ide, i, indexes.length > 1));
  if (all.length === 1) return all[0];
  return {
    technologies: [...new Set(all.flatMap((s) => s.technologies))],
    models: all.flatMap((s) => s.models),
    expected: all.flatMap((s) => s.expected),
    migrations: all.flatMap((s) => s.migrations),
    uses: all.flatMap((s) => s.uses),
    read: all.reduce((n, s) => n + s.read, 0),
    gaps: all.flatMap((s) => s.gaps),
  };
}

async function ofFolder(
  ide: IDE,
  index: ProjectIndex,
  several: boolean,
): Promise<ProjectSchema> {
  const gaps: string[] = [];
  let list = index.files.filter(
    (f) => !isAside(f) && interesting(index, f) && !isSecurityConcern(f),
  );
  if (index.truncated)
    gaps.push("The project has more source files than are indexed.");
  if (list.length > MAX_FILES) {
    gaps.push(
      `${list.length} files could be about a database; ${MAX_FILES} were read.`,
    );
    list = list
      .sort(
        (a, b) =>
          Number(/entit|model|schema|migrat|\.prisma|\.sql/i.test(b)) -
          Number(/entit|model|schema|migrat|\.prisma|\.sql/i.test(a)),
      )
      .slice(0, MAX_FILES)
      .sort();
  }
  const uris = list.map((f) => toFileUri(index, f));
  const stamps = new Map<string, number>();
  for (let i = 0; i < uris.length; i += 500) {
    const got: Awaited<ReturnType<IDE["getFileStats"]>> = await ide
      .getFileStats(uris.slice(i, i + 500))
      .catch(() => ({}));
    uris
      .slice(i, i + 500)
      .forEach((u) => stamps.set(u, got[u]?.lastModified ?? 0));
  }
  const key = uris.map((u) => `${u}@${stamps.get(u)}`).join("\n");
  const is = kept.get(index.rootUri);
  if (is?.key === key) return is.schema;

  // a rule of the whole project, so it is known before the first model
  const words = ["snake", "naming", "strategy"].map((w) => hashWord(stem(w)));
  const snake = [...index.facts].some(
    ([f, x]) => !isAside(f) && words.every((w) => countOf(x.words, w) > 0),
  );
  const found: { file: string; f: FileFound }[] = [];
  let unread = 0;
  for (let i = 0; i < list.length; i += 40)
    found.push(
      ...(
        await Promise.all(
          list.slice(i, i + 40).map(async (file, k) => {
            const uri = uris[i + k];
            const stamp = stamps.get(uri)!;
            const old = files.get(`${uri}|${snake}`);
            if (old && old.stamp === stamp && stamp > 0)
              return { file, f: old };
            try {
              const f = {
                stamp,
                ...readFile(
                  (await ide.readFile(uri)).slice(0, MAX_CHARS),
                  file,
                  { snake },
                ),
              };
              files.set(`${uri}|${snake}`, f);
              return { file, f };
            } catch {
              unread++;
              return undefined;
            }
          }),
        )
      ).filter((x) => x !== undefined),
    );
  if (unread > 0) gaps.push(`${unread} files could not be read.`);

  const schema = together(found, gaps);
  if (several) {
    // the same path can be in two folders
    const name = decodeURIComponent(
      index.rootUri.replace(/\/$/, "").split("/").pop() ?? "",
    );
    const put = (x: { file: string }) => ({ ...x, file: `${name}/${x.file}` });
    schema.models = schema.models.map((m) => ({
      ...m,
      ...put(m),
      fields: m.fields.map((f) => ({ ...f, ...put(f) })),
      relations: m.relations.map((r) => ({ ...r, ...put(r) })),
    }));
    schema.uses = schema.uses.map((u) => ({ ...u, ...put(u) }));
  }
  kept.set(index.rootUri, { key, schema });
  return schema;
}

function readFile(
  raw: string,
  file: string,
  naming: { snake: boolean },
): Omit<FileFound, "stamp"> {
  const out: Omit<FileFound, "stamp"> = {
    models: [],
    bases: new Map(),
    sets: new Map(),
    fluent: new Map(),
    changes: [],
    uses: [],
  };
  const ext = file.slice(file.lastIndexOf(".") + 1);
  if (ext === "sql") {
    const text = upOnly(raw, file);
    const clean = withoutComments(text, "dash");
    if (!/\.down\.sql$|(^|\/)down\.sql$/.test(file))
      out.changes = sqlChanges(clean, (at) => ({
        file,
        line: lineOf(clean, at),
      }));
    if (MIGRATION.test(file) || /(^|\/)V?\d+[^/]*\.sql$/.test(file))
      out.migration = migrationOf(file, raw);
    out.uses = clean
      .split(";")
      .flatMap((s) => tablesIn(s).map((t) => ({ ...t, file, line: 1 })))
      .slice(0, 20);
    return out;
  }
  if (ext === "prisma") {
    out.models = prismaModels(withoutComments(raw, "slash"), file);
    return out;
  }
  const text = withoutComments(
    raw,
    ext === "py" || ext === "rb" ? "hash" : "slash",
  );
  const says = (re: RegExp) => re.test(text);
  if (/^[cm]?[jt]sx?$/.test(ext)) {
    if (
      says(
        /@(Entity|ViewEntity|Table|Column|PrimaryColumn|PrimaryGeneratedColumn|ManyToOne|OneToMany|OneToOne|ManyToMany|CreateDateColumn)\b/,
      )
    ) {
      const d = decoratedModels(text, raw, file, naming);
      out.models.push(...d.models);
      out.bases = d.bases;
    }
    if (says(/\b(pgTable|sqliteTable|mysqlTable|pgSchema)\b/))
      out.models.push(...drizzleModels(text, file));
    if (says(/\bequelize\b|\bsequelize\b|DataTypes\b/))
      out.models.push(...sequelizeModels(text, file));
  } else if (ext === "java" || ext === "kt") {
    if (says(/@(Entity|MappedSuperclass)\b/)) {
      const d = decoratedModels(text, raw, file, naming);
      out.models.push(...d.models);
      out.bases = d.bases;
    }
  } else if (ext === "py") {
    if (
      says(/\bmodels\.\w+Field\b|models\.ForeignKey|models\.Model\b/) &&
      !/(^|\/)migrations\//.test(file)
    )
      out.models.push(...djangoModels(text, file));
    else if (
      says(/__tablename__|\b(Column|mapped_column)\s*\(/) &&
      !says(/\bop\.create_table/)
    )
      out.models.push(...sqlalchemyModels(text, file));
  } else if (ext === "cs") {
    const c = efConfiguration(text);
    out.sets = c.sets;
    out.fluent = c.fluent;
    if (says(/\bclass\s+\w+/)) out.text = text;
  } else if (ext === "php") {
    if (says(/extends\s+(Model|Authenticatable|Pivot)\b/))
      out.models.push(...laravelModels(text, file));
  } else if (ext === "rb" && says(/ApplicationRecord|ActiveRecord::Base/))
    out.models.push(...railsModels(text, file));

  if (
    /(^|\/)db\/schema\.rb$/.test(file) ||
    (MIGRATION.test(file) &&
      says(
        /createTable|create_table|addColumn|add_column|op\.|Schema::|Migration\b|MigrationInterface|queryRunner|\.schema\b|queryInterface|\bup\b/,
      ))
  ) {
    const up = upOnly(text, file);
    out.changes = codeChanges(up, file);
    if (!/schema\.rb$/.test(file)) out.migration = migrationOf(file, raw);
    return out;
  }
  // SQL that stands in the code as text
  for (const m of text.matchAll(
    /(["'`])((?:\\.|(?!\1)[^\\])*)\1|"""([\s\S]*?)"""/g,
  )) {
    const s = m[3] ?? m[2];
    if (s.length < 15 || !SQL_WORDS.some((w) => s.toLowerCase().includes(w)))
      continue;
    for (const t of tablesIn(s))
      out.uses.push({ ...t, file, line: lineOf(text, m.index!) });
  }
  return out;
}

/** What the library writes into its own table once a migration has run. */
function migrationOf(file: string, text: string): Migration | undefined {
  const name = file.split("/").at(-1)!;
  const base = name.replace(/\.\w+$/, "");
  const place = { file, line: 1 };
  const prisma =
    /(?:^|\/)prisma\/(?:.*\/)?migrations\/([^/]+)\/migration\.sql$/.exec(file);
  if (prisma) return { id: prisma[1], technology: "Prisma", ...place };
  const typeorm = /class\s+(\w+\d{10,})\s+implements\s+MigrationInterface/.exec(
    text,
  );
  if (typeorm)
    return {
      id: /\bname\s*=\s*["'`]([^"'`]+)/.exec(text)?.[1] ?? typeorm[1],
      technology: "TypeORM",
      ...place,
    };
  const alembic = /^revision\s*(?::\s*\w+)?\s*=\s*["']([^"']+)/m.exec(text);
  if (alembic) {
    const before = [
      ...(
        /^down_revision\s*(?::[^=\n]+)?=\s*([^\n]+)/m.exec(text)?.[1] ?? ""
      ).matchAll(/["']([^"']+)["']/g),
    ].map((m) => m[1]);
    return { id: alembic[1], technology: "Alembic", before, ...place };
  }
  if (/migrations\/\d{4}_\w+\.py$/.test(file))
    return {
      id: `${file.split("/").at(-3)}.${base}`,
      technology: "Django",
      ...place,
    };
  const rails = /^(\d{14})_\w+\.rb$/.exec(name);
  if (rails) return { id: rails[1], technology: "Rails", ...place };
  if (/^\d{4}_\d\d_\d\d_\d+_\w+\.php$/.test(name))
    return { id: base, technology: "Laravel", ...place };
  const flyway = /^V([\d._]+)__\w+\.sql$/.exec(name);
  if (flyway)
    return { id: flyway[1].replace(/_/g, "."), technology: "Flyway", ...place };
  const ef = /(\d{14}_\w+)\.cs$/.exec(name);
  if (ef) return { id: ef[1], technology: "Entity Framework", ...place };
  if (/queryInterface/.test(text))
    return { id: name, technology: "Sequelize", ...place };
  if (/\bknex\b|exports\.up/.test(text))
    return { id: name, technology: "Knex", ...place };
  return /^\d/.test(name)
    ? { id: base, technology: "SQL", ...place }
    : undefined;
}

function together(
  found: { file: string; f: FileFound }[],
  gaps: string[],
): ProjectSchema {
  const sets = new Map<string, string>();
  const fluent: FileFound["fluent"] = new Map();
  const bases: Bases = new Map();
  for (const { f } of found) {
    f.sets.forEach((v, k) => sets.set(k, v));
    f.fluent.forEach((v, k) => fluent.set(k, v));
    f.bases.forEach((v, k) => bases.set(k, v));
  }
  let models: Found[] = found.flatMap(({ file, f }) =>
    f.text && sets.size + fluent.size > 0
      ? efModels(f.text, file, sets, fluent)
      : f.models,
  );
  // classes of Python that others extend, and that have no table of their own
  const open = new Map(models.map((m) => [m.name, m]));
  models = models.map((m) => {
    const fields = [...m.fields];
    const relations = [...m.relations];
    let parent = m.parent;
    let partial = m.partial;
    for (let n = 0; parent && n < 5; n++) {
      const b = bases.get(parent);
      const p = b ?? (open.get(parent) !== m ? open.get(parent) : undefined);
      if (!p) {
        // a class of a package, or one that was not read
        if (
          !/^(BaseEntity|Model|Base|DeclarativeBase|Object|DbContext)$/.test(
            parent,
          ) &&
          m.technology !== "Laravel" &&
          m.technology !== "Rails"
        )
          partial ??= `it extends ${parent}, which was not found`;
        break;
      }
      for (const f of p.fields)
        if (!fields.some((x) => x.name === f.name)) fields.push(f);
      for (const r of p.relations)
        if (!relations.some((x) => x.name === r.name)) relations.push(r);
      parent = p.parent;
    }
    return { ...m, fields, relations, ...(partial && { partial }) };
  });
  // Order(Stamped) is a model if Stamped is one, wherever that is declared
  const leads = (m: Found, n = 0): boolean => {
    const p = m.parent ? open.get(m.parent) : undefined;
    return !m.maybe || (!!p && n < 5 && leads(p, n + 1));
  };
  models = models.filter((m) => m.tables.length > 0 && leads(m));
  // a finished schema of Rails says it all; its migrations would say it once more
  const rails = found.filter(({ file }) => /(^|\/)db\/schema\.rb$/.test(file));
  const steps = (
    rails.length > 0 ? rails : found.filter(({ f }) => f.changes.length > 0)
  ).sort((a, b) => order(a.file).localeCompare(order(b.file)));
  // a file for tests or an example beside of the migrations is another schema
  const inMigrations = steps.filter(({ f }) => f.migration);
  const used = inMigrations.length > 0 ? inMigrations : steps;
  const expected = fold(used.flatMap(({ f }) => f.changes));
  const migrations = found
    .flatMap(({ f }) => f.migration ?? [])
    .sort((a, b) => order(a.file).localeCompare(order(b.file)));
  const technologies = [
    ...new Set([
      ...models.map((m) => m.technology),
      ...migrations.map((m) => `${m.technology} migrations`),
      ...(expected.length > 0 && migrations.length === 0 && rails.length === 0
        ? ["SQL files"]
        : []),
    ]),
  ];
  return {
    technologies,
    models: models.map(({ parent: _, maybe: __, ...m }) => m),
    expected,
    migrations,
    uses: found.flatMap(({ f }) => f.uses).slice(0, 5000),
    read: found.length,
    gaps: [...gaps],
  };
}
/** Numbers of the same length compare as text. */
const order = (file: string) => {
  const parts = file.split("/");
  const own = /^(migration\.sql|up\.sql)$/.test(parts.at(-1)!)
    ? parts.slice(-2).join("/")
    : parts.at(-1)!;
  return own.replace(/^V?(\d+)/, (_, d: string) => d.padStart(20, "0"));
};

/** Declarations with one of these names, and their fields: how a project without an ORM names its rows. */
export async function plainTypes(
  ide: IDE,
  names: string[],
): Promise<PlainType[]> {
  const plain = (s: string) => s.toLowerCase().replace(/[_\s]/g, "");
  const wanted = new Set(names.flatMap((n) => [n, singular(n)]).map(plain));
  const out: PlainType[] = [];
  for (const index of await getProjectIndexes(ide)) {
    for (const [file, facts] of index.facts) {
      if (out.length >= 200) return out;
      if (isAside(file) || isSecurityConcern(file)) continue;
      const here = facts.declared.filter(
        (d) => /^[A-Z]/.test(d.name) && wanted.has(plain(d.name)),
      );
      if (here.length === 0) continue;
      const raw = await ide.readFile(toFileUri(index, file)).catch(() => "");
      const text = withoutComments(
        raw.slice(0, MAX_CHARS),
        /\.(py|rb)$/.test(file) ? "hash" : "slash",
      );
      for (const d of here)
        out.push({
          name: d.name,
          file,
          line: d.line,
          fields: typeFields(text, d.name, file),
        });
    }
  }
  return out;
}

export function typeFields(text: string, name: string, file: string): string[] {
  if (file.endsWith(".py")) {
    const body =
      new RegExp(
        `^class\\s+${name}\\b[^\\n]*\\n((?:[ \\t]+[^\\n]*\\n?|\\n)*)`,
        "m",
      ).exec(text)?.[1] ?? "";
    return [...body.matchAll(/^(?: {2,4}|\t)(\w+)\s*:/gm)].map((m) => m[1]);
  }
  const head = new RegExp(
    `(?:interface|class|type|struct|record)\\s+${name}\\b[^{;]*\\{|type\\s+${name}\\s+struct\\s*\\{`,
  ).exec(text);
  if (!head) return [];
  const open = head.index + head[0].length - 1;
  const close = closing(text, open);
  if (close < 0) return [];
  const body = text.slice(open + 1, close);
  if (file.endsWith(".go"))
    return [
      ...body.matchAll(
        /^\s*([A-Z]\w*)\s+[^\n`]+(?:`[^`]*\bdb:"([^",]+)[^`]*`)?/gm,
      ),
    ].map((m) => m[2] ?? m[1]);
  if (file.endsWith(".rs"))
    return [...body.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?(\w+)\s*:/gm)].map(
      (m) => m[1],
    );
  if (/\.(java|kt|cs)$/.test(file))
    return [
      ...body.matchAll(
        /^\s*(?:private|public|protected)\s+(?:final\s+)?[\w<>?.[\]]+\s+(\w+)\s*(?=[;={])/gm,
      ),
    ].map((m) => m[1]);
  // only what stands at the level of the type itself
  let flat = body.replace(
    /@\w[\w.]*(?:\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))?/g,
    (d) => d.replace(/[^\n]/g, " "),
  );
  for (let i = flat.indexOf("{"); i >= 0; i = flat.indexOf("{", i + 1)) {
    const c = closing(flat, i);
    if (c < 0) break;
    flat = flat.slice(0, i) + " ".repeat(c + 1 - i) + flat.slice(c + 1);
  }
  return [
    ...flat.matchAll(
      /(?:^|[;,\n])\s*(?:(?:readonly|public|private|protected)\s+)*["']?(\w+)["']?\s*[?!]?\s*:/g,
    ),
  ].map((m) => m[1]);
}
