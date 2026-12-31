import type { ToolPolicy } from "@continuedev/terminal-security";

import type { Tool } from "../..";
import { DatabaseManager } from "../../database/manager";
import { PURPOSE } from "../approval/plan";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const CONNECTION = {
  type: "string",
  description: "Name of the connection; default: the active one",
};
export const PARAMS = {
  type: ["object", "array"],
  description:
    "Values for $1, $2 or ? as a list, for :name as an object. Never write values from elsewhere into the SQL",
};

export const dbConnectTool: Tool = {
  type: "function",
  displayTitle: "Databases",
  wouldLikeTo: "connect to a database",
  isCurrently: "looking at the database connections",
  hasAlready: "looked at the database connections",
  readonly: true,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.DbConnect,
    description:
      "Database connections (PostgreSQL, SQLite). Without arguments: lists them and what is connected. connection: connects to one that the user has set up, and makes it the active one. file: opens a SQLite file of the workspace, read-only. The user sets connections up in Settings → Databases, or approves one that the project configures (db_find_config, db_use_config). Never ask for a password or a connection string, and never read one from project files yourself.",
    parameters: {
      type: "object",
      properties: {
        connection: { type: "string", description: "Name of the connection" },
        file: { type: "string", description: "Path of a .db/.sqlite file" },
        disconnect: { type: "string", description: "Name of the one to close" },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
  // what is connected already was allowed before; everything new is asked for, whatever is set
  preprocessArgs: async (args, { ide }) => ({
    open:
      typeof args.connection === "string" &&
      !args.file &&
      (await DatabaseManager.getInstance()
        .current(ide, args.connection)
        .then(
          () => true,
          () => false,
        )),
  }),
  evaluateToolCallPolicy: (
    base: ToolPolicy,
    args: Record<string, unknown>,
    processed?: Record<string, unknown>,
  ): ToolPolicy =>
    base === "disabled" ||
    !(args.connection || args.file) ||
    processed?.open === true
      ? base
      : "allowedWithPermission",
  toolCallIcon: "CircleStackIcon",
};

export const dbFindConfigTool: Tool = {
  type: "function",
  displayTitle: "Find Database Configuration",
  wouldLikeTo: "look for the database configuration of the project",
  isCurrently: "looking for the database configuration of the project",
  hasAlready: "looked for the database configuration of the project",
  readonly: true,
  isInstant: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.DbFindConfig,
    description:
      "Which databases the project is configured for (.env files, ORM and framework configuration): kind, host, database, environment with the reason, whether it is complete and what is missing. Passwords and user names are only reported as available. Connects to nothing. Use it instead of reading .env or configuration files.",
    parameters: {
      type: "object",
      properties: {
        search: {
          type: "string",
          description: "Part of a file, environment or database name",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
  toolCallIcon: "CircleStackIcon",
};

export const dbUseConfigTool: Tool = {
  type: "function",
  displayTitle: "Connect With Project Configuration",
  wouldLikeTo: "connect to the database that the project configures",
  isCurrently: "connecting to the database that the project configures",
  hasAlready: "connected to the database that the project configures",
  readonly: true,
  isInstant: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.DbUseConfig,
    description:
      "Connect, read-only, with a configuration that db_find_config has found. The user sees what it is and approves it. config is the name from db_find_config; it can be left out if there is only one. If there are several, ask the user which one before. After a refusal do not try another one.",
    parameters: {
      type: "object",
      properties: {
        config: {
          type: "string",
          description: "Name, for example .env:DATABASE_URL",
        },
        purpose: PURPOSE,
      },
    },
  },
  defaultToolPolicy: "allowedWithPermission",
  // whatever is set for it: the user decides about credentials that were found
  evaluateToolCallPolicy: (base) =>
    base === "disabled" ? base : "allowedWithPermission",
  toolCallIcon: "CircleStackIcon",
};

export const dbInspectTool: Tool = {
  type: "function",
  displayTitle: "Inspect Database",
  wouldLikeTo: "inspect the database",
  isCurrently: "inspecting the database",
  hasAlready: "inspected the database",
  readonly: true,
  isInstant: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.DbInspect,
    description:
      "Structure and state of the connected database, from its catalog. Begin with what=overview for one you do not know; look at a table before you write SQL for it.\n" +
      "overview: tables, sizes, foreign keys, central tables. tables: list (search, schema). table: columns, keys, indexes, checks. relationships: foreign keys. stats: row count (exact=true counts), missing and different values. " +
      "views, triggers, functions, sequences, constraints, types: with name one of them in full. dependencies: what uses a table. " +
      "quality: missing, duplicate, orphaned and odd values of a table. slow: missing indexes, full scans, slow statements. compare: whether table and with hold the same rows. compare_schemas: structure of schema against with (a schema, or connection:schema). history: queries of this window. schemas, databases: lists. " +
      "What the project calls a table is in db_project; for writing SQL take db_schematic. Anything else of the catalog: db_query on information_schema, pg_catalog or sqlite_schema.",
    parameters: {
      type: "object",
      required: ["what"],
      properties: {
        what: {
          type: "string",
          enum: [
            "overview",
            "tables",
            "table",
            "relationships",
            "dependencies",
            "views",
            "triggers",
            "functions",
            "sequences",
            "constraints",
            "types",
            "stats",
            "quality",
            "slow",
            "compare",
            "compare_schemas",
            "schemas",
            "databases",
            "history",
          ],
        },
        table: { type: "string", description: "users or public.users" },
        with: {
          type: "string",
          description: "The other table or schema, for compare",
        },
        schema: { type: "string" },
        name: { type: "string", description: "One view, trigger, function …" },
        search: { type: "string", description: "Part of a table name" },
        exact: { type: "boolean", description: "Count, do not estimate" },
        connection: CONNECTION,
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
  toolCallIcon: "CircleStackIcon",
};

export const dbProjectTool: Tool = {
  type: "function",
  displayTitle: "Database and Project",
  wouldLikeTo: "compare the database with the project",
  isCurrently: "comparing the database with the project",
  hasAlready: "compared the database with the project",
  readonly: true,
  isInstant: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.DbProject,
    description:
      "What the project calls the tables of the connected database, with file, line and how sure it is. Reads models, migrations and SQL of the source (TypeORM, Prisma, Drizzle, Sequelize, SQLAlchemy, Django, EF, JPA, Laravel, Rails, plain SQL).\n" +
      "map: tables and their models (table= one with columns and evidence). table: all about one table: model, columns, relations, who uses it. schema: the whole database on a page. relations: foreign keys against relations of the application. " +
      "drift: where source, migrations and database differ. unmapped: tables, columns and models without the other side. unused: tables that the source does not name (only a guess).",
    parameters: {
      type: "object",
      required: ["what"],
      properties: {
        what: {
          type: "string",
          enum: [
            "map",
            "table",
            "schema",
            "relations",
            "drift",
            "unmapped",
            "unused",
          ],
        },
        table: {
          type: "string",
          description: "Name of the table or of its model",
        },
        schema: { type: "string" },
        connection: CONNECTION,
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
  toolCallIcon: "CircleStackIcon",
};

export const dbSchematicTool: Tool = {
  type: "function",
  displayTitle: "Database Schematic",
  wouldLikeTo: "look at the tables for this",
  isCurrently: "looking at the tables for this",
  hasAlready: "looked at the tables for this",
  readonly: true,
  isInstant: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.DbSchematic,
    description:
      "Call this before you write SQL. Returns the dialect and only the tables that are needed: columns, types, keys, rules, the project's names, and how to join them. task: the question in the user's words; tables: if you know them already. from and to: only the ways to join two tables, with the alternatives when there are several.",
    parameters: {
      type: "object",
      properties: {
        task: { type: "string", description: "The question to answer" },
        tables: {
          type: "array",
          items: { type: "string" },
          description: "Names of tables or models",
        },
        from: { type: "string" },
        to: { type: "string" },
        schema: { type: "string" },
        connection: CONNECTION,
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
  toolCallIcon: "CircleStackIcon",
};

export const dbQueryTool: Tool = {
  type: "function",
  displayTitle: "Query Database",
  wouldLikeTo: "query the database",
  isCurrently: "querying the database",
  hasAlready: "queried the database",
  readonly: true,
  isInstant: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.DbQuery,
    description:
      "Run one SELECT on the connected database; the database refuses everything that writes. Let the database count, group and join instead of fetching rows. To go on with the rows (statistics, chart, export, join with a file) use save_as: they are kept as a dataset and need not be shown.",
    parameters: {
      type: "object",
      required: ["sql"],
      properties: {
        sql: { type: "string" },
        params: PARAMS,
        limit: { type: "number", description: "Rows (default 50)" },
        offset: {
          type: "number",
          description: "Rows to skip; needs an ORDER BY",
        },
        save_as: { type: "string", description: "Name of a dataset" },
        explain: {
          type: "string",
          enum: ["plan", "analyze"],
          description: "The query plan instead; analyze runs it and measures",
        },
        connection: CONNECTION,
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
  toolCallIcon: "CircleStackIcon",
};

export const dbWriteTool: Tool = {
  type: "function",
  displayTitle: "Change Database",
  wouldLikeTo: "change the database",
  isCurrently: "changing the database",
  hasAlready: "changed the database",
  readonly: false,
  isInstant: false,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.DbWrite,
    description:
      "Change data or structure, only when the user asked for the change. The user sees the exact statements, values and number of rows, and approves each call. All statements are one transaction: they are all done or none is. Look at the rows with db_query first. Works only for connections the user has set to allow writing. After a refusal do not try it another way.",
    parameters: {
      type: "object",
      required: ["statements"],
      properties: {
        statements: {
          type: "array",
          items: {
            type: "object",
            required: ["sql"],
            properties: { sql: { type: "string" }, params: PARAMS },
          },
          description: "INSERT, UPDATE, DELETE, CREATE …; up to 10",
        },
        connection: CONNECTION,
        purpose: PURPOSE,
      },
    },
  },
  defaultToolPolicy: "allowedWithPermission",
  // whatever is set for it: the user sees each one
  evaluateToolCallPolicy: (base) =>
    base === "disabled" ? base : "allowedWithPermission",
  toolCallIcon: "CircleStackIcon",
};
