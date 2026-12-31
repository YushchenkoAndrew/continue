/** The structure of a connection and what the project says about it, together. */
import type { IDE } from "../..";
import type { Connection } from "../manager";
import type { TableDetails } from "../types";
import { Applied, mapProject, Mapping } from "./map";
import { plainTypes, projectSchema } from "./scan";
import type { ProjectSchema } from "./types";

const KEPT_MS = 20_000;
const kept = new WeakMap<
  object,
  { at: number; schema?: string; tables: Promise<TableDetails[]> }
>();

/** The catalog, kept for a moment: one question often leads to several calls. */
export function structure(
  c: Connection,
  schema?: string,
): Promise<TableDetails[]> {
  const is = kept.get(c.driver);
  if (is && is.schema === schema && Date.now() - is.at < KEPT_MS)
    return is.tables;
  const tables = c.driver.details(schema);
  kept.set(c.driver, { at: Date.now(), schema, tables });
  tables.catch(() => kept.delete(c.driver));
  return tables;
}
/** Something was changed through this connection. */
export const forgetStructure = (c: Connection) => void kept.delete(c.driver);

export async function mapping(
  ide: IDE,
  c: Connection,
  schema?: string,
): Promise<Mapping> {
  const [tables, project] = await Promise.all([
    structure(c, schema),
    projectSchema(ide).catch((e): ProjectSchema => ({
      technologies: [],
      models: [],
      expected: [],
      migrations: [],
      uses: [],
      read: 0,
      gaps: [`the source: ${e instanceof Error ? e.message : e}`],
    })),
  ]);
  const known = new Set(
    project.models.flatMap((m) => m.tables.map((n) => n.toLowerCase())),
  );
  const open = tables.filter(
    (t) => t.kind !== "view" && !known.has(t.name.toLowerCase()),
  );
  const types =
    open.length > 0
      ? await plainTypes(
          ide,
          open.map((t) => t.name),
        ).catch(() => [])
      : [];
  return mapProject(project, tables, c.profile.kind, types);
}

const TABLES: {
  technology: string;
  table: string;
  needs: string;
  sql: string;
}[] = [
  {
    technology: "Laravel",
    table: "migrations",
    needs: "migration",
    sql: "SELECT migration FROM migrations",
  },
  {
    technology: "TypeORM",
    table: "migrations",
    needs: "timestamp",
    sql: "SELECT name FROM migrations",
  },
  {
    technology: "Prisma",
    table: "_prisma_migrations",
    needs: "migration_name",
    sql: "SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL",
  },
  {
    technology: "Knex",
    table: "knex_migrations",
    needs: "name",
    sql: "SELECT name FROM knex_migrations",
  },
  {
    technology: "Alembic",
    table: "alembic_version",
    needs: "version_num",
    sql: "SELECT version_num FROM alembic_version",
  },
  {
    technology: "Rails",
    table: "schema_migrations",
    needs: "version",
    sql: "SELECT version FROM schema_migrations",
  },
  {
    technology: "Django",
    table: "django_migrations",
    needs: "app",
    sql: "SELECT app || '.' || name FROM django_migrations",
  },
  {
    technology: "Flyway",
    table: "flyway_schema_history",
    needs: "version",
    sql: "SELECT version FROM flyway_schema_history WHERE success AND version IS NOT NULL",
  },
  {
    technology: "Entity Framework",
    table: "__EFMigrationsHistory",
    needs: "MigrationId",
    sql: 'SELECT "MigrationId" FROM "__EFMigrationsHistory"',
  },
  {
    technology: "Sequelize",
    table: "SequelizeMeta",
    needs: "name",
    sql: 'SELECT name FROM "SequelizeMeta"',
  },
];

/** What the libraries wrote down of the migrations that have run here. */
export async function appliedMigrations(
  c: Connection,
  map: Mapping,
  signal: AbortSignal,
): Promise<Applied> {
  const out: Applied = new Map();
  for (const t of TABLES) {
    if (!map.project.migrations.some((m) => m.technology === t.technology))
      continue;
    const is = map.tables.find(
      (x) =>
        x.table.name === t.table &&
        x.table.fields.some((f) => f.name === t.needs),
    );
    if (!is) continue;
    const r = await c.driver
      .read(t.sql, [], {
        limit: 20_000,
        maxChars: 4_000_000,
        timeoutMs: 10_000,
        signal,
      })
      .catch(() => undefined);
    if (!r) continue;
    const ids = new Set(r.rows.map((x) => String(x[0])));
    if (t.technology === "Alembic") {
      // only the last one is written down: all before it have run as well
      const by = new Map(
        map.project.migrations
          .filter((m) => m.technology === "Alembic")
          .map((m) => [m.id, m]),
      );
      for (const id of ids) by.get(id)?.before?.forEach((b) => ids.add(b));
    }
    if (t.technology === "Flyway")
      [...ids].forEach((i) => ids.add(i.replace(/_/g, ".")));
    out.set(t.technology, ids);
  }
  return out;
}
