/** What the source of a project says about its database. Found by reading, never by running it. */

export type Technology =
  | "TypeORM"
  | "Prisma"
  | "Drizzle"
  | "Sequelize"
  | "SQLAlchemy"
  | "Django"
  | "Entity Framework"
  | "Hibernate/JPA"
  | "Laravel"
  | "Rails"
  | "SQL";

export interface Place {
  /** Relative to the workspace folder. */
  file: string;
  line: number;
}

export interface ProjectField extends Place {
  name: string;
  /** What the column is called, and whether the source says so or it follows from a rule of the library. */
  column: string;
  columnBy: "declared" | "rule";
  type?: string;
  /** Missing: the source does not say. */
  nullable?: boolean;
  key?: boolean;
  unique?: boolean;
}

export interface ProjectRelation extends Place {
  /** Property or method. */
  name: string;
  /** Name of the model on the other side. */
  to: string;
  kind: "many-to-one" | "one-to-many" | "one-to-one" | "many-to-many";
  /** Columns of this model that hold the key; only on the side that has it. */
  columns?: string[];
  columnsBy?: "declared" | "rule";
  /** Table between the two, for many-to-many. */
  through?: string;
}

export interface ProjectModel extends Place {
  name: string;
  technology: Technology;
  /** Names the table can have; the first is what the rule of the library gives. */
  tables: string[];
  tableBy: "declared" | "rule";
  schema?: string;
  fields: ProjectField[];
  relations: ProjectRelation[];
  /** Why there may be more fields than these. */
  partial?: string;
  /** The source says that it is not to be used any more. */
  deprecated?: boolean;
}

/** One step of a migration or of a file with SQL. */
export type SchemaChange = Place & { table: string; schema?: string } & (
    | { op: "create"; columns: ColumnSpec[] }
    | { op: "drop" }
    | { op: "rename"; to: string }
    | { op: "add"; columns: ColumnSpec[] }
    | { op: "dropColumn"; column: string }
    | { op: "renameColumn"; column: string; to: string }
    | { op: "reference"; columns: string[]; to: string; references: string[] }
  );
export interface ColumnSpec {
  name: string;
  type?: string;
  nullable?: boolean;
  key?: boolean;
  unique?: boolean;
  references?: { table: string; column?: string };
  /** Where it is in the file, if that is another line than the one of the step. */
  line?: number;
}

/** A table as the migrations leave it, taken together in their order. */
export interface ExpectedTable extends Place {
  name: string;
  schema?: string;
  columns: (ColumnSpec & Place)[];
  references: ({
    columns: string[];
    to: string;
    references: string[];
  } & Place)[];
}

export interface Migration extends Place {
  /** As the table of applied migrations calls it. */
  id: string;
  technology: string;
  /** Those that it follows, where the database keeps only the last one. */
  before?: string[];
}

/** SQL in the source that names a table. */
export interface TableUse extends Place {
  table: string;
  /** SELECT, INSERT, JOIN … */
  verb: string;
}

/** An interface, a class or a struct that has the name of a table: what a project without an ORM has. */
export interface PlainType extends Place {
  name: string;
  fields: string[];
}

export interface ProjectSchema {
  technologies: string[];
  models: ProjectModel[];
  /** By lower-case name; empty where there are no migrations or SQL files. */
  expected: ExpectedTable[];
  migrations: Migration[];
  uses: TableUse[];
  /** Files that were read. */
  read: number;
  /** What could not be looked at, or only in part. */
  gaps: string[];
}
