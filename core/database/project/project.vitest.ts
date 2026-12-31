import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { walkDirCache } from "../../indexing/walkDir";
import FileSystemIde from "../../util/filesystem";
import { forgetIndexes } from "../../tools/projectIndex/projectIndex";
import {
  codeChanges,
  columnSpec,
  fold,
  sqlChanges,
  tablesIn,
  upOnly,
} from "./changes";
import { forgetProjectSchemas, projectSchema, typeFields } from "./scan";
import * as P from "./testProjects";
import type { ProjectModel } from "./types";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "schema-"));
  forgetIndexes();
  forgetProjectSchemas();
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const read = (files: P.Files) => {
  walkDirCache.invalidate();
  P.writeFiles(dir, files);
  return projectSchema(new FileSystemIde(pathToFileURL(dir).toString()));
};
/** name(!=not null, ?=may be missing)=column:type */
const brief = (m: ProjectModel | undefined) =>
  m?.fields.map(
    (f) =>
      `${f.name}${f.key ? "*" : f.nullable === undefined ? "" : f.nullable ? "?" : "!"}=${f.column}${f.type ? `:${f.type}` : ""}`,
  );
const of = (models: ProjectModel[], name: string) =>
  models.find((m) => m.name === name);
const joins = (m: ProjectModel | undefined) =>
  m?.relations
    .filter((r) => r.columns)
    .map((r) => `${r.name}:${r.columns}(${r.columnsBy})>${r.to}`);

describe("models are read from the source", () => {
  it("TypeORM", async () => {
    const { models, uses, technologies } = await read(P.TYPEORM);
    expect(technologies).toEqual(["TypeORM"]);
    expect(models.map((m) => `${m.name}=${m.tables[0]}`).sort()).toEqual([
      "Order=ord_hdr",
      "OrderItem=ord_item",
      "Product=prod_ref",
      "UserAccount=usr_acc",
    ]);
    const user = of(models, "UserAccount");
    expect(user).toMatchObject({
      tableBy: "declared",
      file: "src/entities/user-account.entity.ts",
      line: 6,
    });
    expect(brief(user)).toEqual([
      "email!=email:text",
      "fullName?=full_name:varchar",
      "createdAt!=created_at:timestamp",
      "id*=id:integer",
    ]);
    expect(user!.fields[1]).toMatchObject({ line: 12, columnBy: "declared" });
    expect(user!.partial).toBeUndefined();
    expect(joins(of(models, "Order"))).toEqual([
      "user:user_id(declared)>UserAccount",
    ]);
    expect(joins(of(models, "OrderItem"))).toEqual([
      "order:order_id(declared)>Order",
      "product:prod_id(declared)>Product",
    ]);
    expect(brief(of(models, "OrderItem"))).toEqual([
      "quantity!=quantity:int",
      "unitPrice!=unit_price:numeric",
      "id*=id:integer",
    ]);
    // tests are no use of it
    expect(uses).toEqual([
      {
        table: "ord_hdr",
        verb: "SELECT",
        file: "src/orders/orders.service.ts",
        line: 6,
      },
    ]);
  });
  it("TypeORM names by rule, and with a strategy for underscores", async () => {
    const entity = `@Entity()\nexport class PostTag {\n  @PrimaryGeneratedColumn("uuid") id: string;\n  @Column() shownAt: Date;\n  @ManyToOne(() => Tag) mainTag: Tag;\n  @Column(() => Address) address: Address;\n}\n/** @deprecated use PostTag */\n@Entity({ schema: "old" })\nexport class Label { @PrimaryColumn() code: string }\n`;
    const a = await read({ "src/a.entity.ts": entity });
    expect(of(a.models, "PostTag")).toMatchObject({
      tables: ["post_tag"],
      tableBy: "rule",
      partial: "address is an embedded class",
    });
    expect(brief(of(a.models, "PostTag"))).toEqual([
      "id*=id:uuid",
      "shownAt!=shownAt:timestamp",
    ]);
    expect(joins(of(a.models, "PostTag"))).toEqual([
      "mainTag:mainTagId(rule)>Tag",
    ]);
    expect(of(a.models, "Label")).toMatchObject({
      deprecated: true,
      schema: "old",
    });
    expect(of(a.models, "PostTag")!.deprecated).toBeUndefined();
    forgetIndexes();
    forgetProjectSchemas();
    const b = await read({
      "src/db.ts": `import { SnakeNamingStrategy } from "typeorm-naming-strategies";\nexport const s = new SnakeNamingStrategy();`,
    });
    expect(brief(of(b.models, "PostTag"))![1]).toBe(
      "shownAt!=shown_at:timestamp",
    );
    expect(joins(of(b.models, "PostTag"))).toEqual([
      "mainTag:main_tag_id(rule)>Tag",
    ]);
  });
  it("a TypeORM entity of a real NestJS project", async () => {
    const { models } = await read({
      "src/supplier/supplier-event.entity.ts": `import { ApiProperty } from '@nestjs/swagger';
import { Entity, Column, Index, ManyToOne, JoinColumn, RelationId, ManyToMany, JoinTable, Relation } from 'typeorm';

const COLUMN = 'x';
/**
 * Something a supplier did. See {@link Supplier}.
 */
@Index(['supplierId', 'kind'], { unique: true })
@Index('idx_a', { synchronize: false })
@Entity('supplier_events', { schema: 'core', orderBy: { createdAt: 'DESC' } })
export class SupplierEvent<T extends object = {}> extends AbstractEntity implements HasId {
  static readonly LIMIT = 10;
  private cache = new Map<string, { a: number }>();

  @ApiProperty({ type: () => [Supplier], description: "it's (a) } test" })
  @ManyToOne((type) => Supplier, (s) => s.events, { onDelete: 'CASCADE', eager: false })
  @JoinColumn([{ name: 'supplier_id', referencedColumnName: 'id' }])
  public readonly supplier!: Relation<Supplier>;

  @Column('uuid', { name: 'supplier_id' })
  supplierId!: string;

  @ApiProperty({ enum: Kind })
  @Column({
    type: 'enum',
    enum: Kind, // the kind
    default: Kind.A,
  })
  kind: Kind = Kind.A;

  @Column({ type: 'jsonb', default: () => "'{}'" })
  meta: { a: string; b: { c: number } };

  @Column('text', { array: true, default: [] }) tags: string[];
  @Column({ type: 'timestamptz', name: 'happened_at', transformer: { to: (v) => v, from: (v) => new Date(v) } })
  happenedAt: Date;
  @RelationId((e: SupplierEvent) => e.supplier) relId: string;

  @ManyToMany(() => User)
  @JoinTable({ name: 'supplier_event_users', joinColumn: { name: 'event_id' } })
  users: User[];

  constructor(partial?: Partial<SupplierEvent>) {
    super();
    Object.assign(this, partial);
  }
  async find(@Inject('a') a: string): Promise<{ b: number }> { return { b: 1 }; }
}
@Entity()
export class Supplier { @PrimaryGeneratedColumn('increment', { type: 'bigint' }) id: string; }
`,
      "src/common/abstract.entity.ts": `export abstract class AbstractEntity {
  @PrimaryGeneratedColumn('uuid') id: string;
  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' }) createdAt: Date;
}`,
    });
    const e = of(models, "SupplierEvent");
    expect(e).toMatchObject({
      tables: ["supplier_events"],
      schema: "core",
      tableBy: "declared",
      line: 11,
    });
    expect(e!.partial).toBeUndefined();
    expect(brief(e)).toEqual([
      "supplierId!=supplier_id:uuid",
      "kind!=kind:enum",
      "meta!=meta:jsonb",
      "tags!=tags:text[]",
      "happenedAt!=happened_at:timestamptz",
      "id*=id:uuid",
      "createdAt!=created_at:timestamptz",
    ]);
    expect(e!.relations).toMatchObject([
      { name: "supplier", to: "Supplier", columns: ["supplier_id"], line: 18 },
      {
        name: "users",
        to: "User",
        kind: "many-to-many",
        through: "supplier_event_users",
      },
    ]);
    expect(brief(of(models, "Supplier"))).toEqual(["id*=id:bigint"]);
  });
  it("Prisma", async () => {
    const { models } = await read(P.PRISMA);
    expect(brief(of(models, "Order"))).toEqual([
      "id*=id:integer",
      "userId!=user_id:integer",
      "status!=status:Status",
      "total!=total_amount:Decimal(12, 2)",
      "placedAt?=placed_at:timestamp",
    ]);
    expect(joins(of(models, "Order"))).toEqual([
      "user:user_id(declared)>UserAccount",
    ]);
    expect(of(models, "UserAccount")).toMatchObject({
      tables: ["usr_acc"],
      line: 6,
    });
  });
  it("Drizzle", async () => {
    const { models } = await read(P.DRIZZLE);
    expect(brief(of(models, "orders"))).toEqual([
      "id*=id:integer",
      "userId!=user_id:integer",
      "status!=status:text",
      "total!=total_amount:numeric",
      "placedAt?=placed_at:timestamp",
    ]);
    expect(joins(of(models, "orders"))).toEqual([
      "userId:user_id(declared)>accounts",
    ]);
    expect(of(models, "accounts")!.relations).toMatchObject([
      { name: "orders", kind: "one-to-many" },
    ]);
  });
  it("Sequelize", async () => {
    const { models } = await read(P.SEQUELIZE);
    expect(brief(of(models, "Account"))).toEqual([
      "email!=email:string",
      "fullName=full_name:string",
    ]);
    expect(brief(of(models, "Order"))).toEqual([
      "status=status:string",
      "totalAmount!=total_amount:decimal",
    ]);
    expect(joins(of(models, "Order"))).toEqual([
      "buyer:user_id(declared)>Account",
    ]);
    expect(of(models, "Order")!.partial).toContain("added by the library");
  });
  it("SQLAlchemy", async () => {
    const { models } = await read(P.SQLALCHEMY);
    expect(brief(of(models, "UserAccount"))).toEqual([
      "email!=email:string",
      "full_name?=full_name:text",
      "created_at!=created_at:datetime",
      "id*=id:integer",
    ]);
    expect(joins(of(models, "Order"))).toEqual([
      "user_id:user_id(declared)>usr_acc",
    ]);
    expect(
      of(models, "Order")!.fields.find((f) => f.name === "total"),
    ).toMatchObject({ column: "total_amount", line: 20 });
    expect(models).toHaveLength(2);
  });
  it("Django", async () => {
    const { models } = await read(P.DJANGO);
    expect(models.map((m) => m.tables[0])).toEqual([
      "usr_acc",
      "ord_hdr",
      "shop_coupon",
    ]);
    expect(brief(of(models, "UserAccount"))).toEqual([
      "id*=id:integer",
      "email!=email:varchar",
      "full_name?=full_name:varchar",
      "created_at!=created_at:timestamp",
    ]);
    expect(joins(of(models, "Order"))).toEqual([
      "user:user_id(rule)>UserAccount",
    ]);
  });
  it("Entity Framework", async () => {
    const { models } = await read(P.EF);
    expect(models.map((m) => `${m.name}=${m.tables[0]}`)).toEqual([
      "UserAccount=usr_acc",
      "Order=ord_hdr",
    ]);
    expect(brief(of(models, "Order"))).toEqual([
      "Id*=Id:integer",
      "UserId!=user_id:integer",
      "Total!=total_amount:numeric",
    ]);
    expect(brief(of(models, "UserAccount"))).toEqual([
      "Id*=Id:integer",
      "Email!=Email:text",
      "FullName?=full_name:text",
    ]);
    expect(of(models, "Order")!.relations).toMatchObject([
      { name: "User", to: "UserAccount", kind: "many-to-one" },
    ]);
  });
  it("Hibernate/JPA", async () => {
    const { models } = await read(P.JPA);
    expect(brief(of(models, "Order"))).toEqual([
      "id*=id:bigint",
      "total!=total_amount:numeric",
      "status=status:text",
      "placedAt=placed_at:timestamp",
    ]);
    expect(joins(of(models, "Order"))).toEqual([
      "user:user_id(declared)>UserAccount",
    ]);
    expect(brief(of(models, "UserAccount"))).toEqual([
      "id*=id:bigint",
      "email=email:text",
    ]);
  });
  it("Laravel, with the columns from its migrations", async () => {
    const { models, expected, migrations } = await read(P.LARAVEL);
    expect(of(models, "Order")).toMatchObject({
      tables: ["ord_hdr"],
      fields: [],
    });
    expect(joins(of(models, "Order"))).toEqual([
      "user:user_id(declared)>UserAccount",
    ]);
    expect(
      expected.map(
        (t) =>
          `${t.name}: ${t.columns.map((c) => `${c.name}${c.nullable ? "?" : ""}`)}`,
      ),
    ).toEqual([
      "usr_acc: id,email,full_name?,created_at",
      "ord_hdr: id,user_id,status,total_amount,placed_at?",
    ]);
    expect(expected[1].references).toMatchObject([
      { columns: ["user_id"], to: "usr_acc", line: 12 },
    ]);
    expect(migrations).toMatchObject([
      { id: "2024_01_01_000000_create_usr_acc", technology: "Laravel" },
    ]);
  });
  it("Rails, with the columns from schema.rb", async () => {
    const { models, expected } = await read(P.RAILS);
    expect(joins(of(models, "Order"))).toEqual([
      "user:user_id(rule)>UserAccount",
    ]);
    expect(expected[1].columns.map((c) => c.name)).toEqual([
      "id",
      "user_id",
      "status",
      "total_amount",
      "placed_at",
    ]);
    expect(expected[1].references).toMatchObject([{ to: "usr_acc" }]);
  });
  it("a project without any library", async () => {
    const { models, expected, uses, technologies } = await read(P.RAW);
    expect(models).toEqual([]);
    expect(technologies).toEqual(["SQL migrations"]);
    expect(expected.map((t) => t.name)).toEqual([
      "customers",
      "products",
      "orders",
    ]);
    expect(expected[2].columns.map((c) => c.name)).toEqual([
      "id",
      "customer_id",
      "status",
      "ordered_at",
      "coupon",
    ]);
    expect(expected[2].columns[4]).toMatchObject({
      file: "sql/002_coupon.sql",
      line: 1,
    });
    expect(expected[2].references).toMatchObject([
      {
        columns: ["customer_id"],
        to: "customers",
        references: ["id"],
        file: "sql/001_init.sql",
        line: 9,
      },
    ]);
    // words of a sentence can be among them; only names of real tables are looked at
    expect(uses.slice(0, 2)).toMatchObject([
      { table: "orders", file: "src/orders.ts", line: 4 },
      { table: "customers" },
    ]);
  });
  it("reads a file again only when it has changed", async () => {
    await read(P.PRISMA);
    const f = path.join(dir, "prisma/schema.prisma");
    fs.writeFileSync(
      f,
      fs.readFileSync(f, "utf8").replace('@@map("ord_hdr")', '@@map("orders")'),
    );
    fs.utimesSync(f, new Date(), new Date(Date.now() + 5000));
    const { models } = await projectSchema(
      new FileSystemIde(pathToFileURL(dir).toString()),
    );
    expect(of(models, "Order")!.tables).toEqual(["orders"]);
  });
});

describe("migrations", () => {
  const steps = (text: string, file = "m/migrations/1-a.ts") =>
    fold(codeChanges(upOnly(text, file), file));
  const cols = (t: ReturnType<typeof fold>) =>
    t.map(
      (x) =>
        `${x.name}: ${x.columns.map((c) => `${c.name}${c.key ? "*" : c.nullable ? "?" : ""}:${c.type}`).join(" ")}${x.references.map((r) => ` [${r.columns}>${r.to}.${r.references}]`).join("")}`,
    );
  it("TypeORM, as SQL and by its own calls, only the way up", () => {
    expect(
      cols(
        steps(`export class A1700000000001 implements MigrationInterface {
  public async up(q: QueryRunner): Promise<void> {
    await q.query(\`CREATE TABLE "a" ("id" SERIAL NOT NULL, "name" character varying(20), "price" numeric(10,2) NOT NULL DEFAULT 0, CONSTRAINT "PK_1" PRIMARY KEY ("id"))\`);
    await q.query(\`ALTER TABLE "a" ADD "b_id" integer, DROP COLUMN "price"\`);
    await q.query(\`ALTER TABLE "a" ADD CONSTRAINT "FK_1" FOREIGN KEY ("b_id") REFERENCES "b"("id") ON DELETE CASCADE\`);
    await q.createTable(new Table({ name: "b", columns: [{ name: "id", type: "int", isPrimary: true }, { name: "x", type: "text", isNullable: true }], foreignKeys: [{ columnNames: ["x"], referencedTableName: "a", referencedColumnNames: ["id"] }] }), true);
    await q.addColumn("b", new TableColumn({ name: "y", type: "varchar", isNullable: false }));
    await q.renameColumn("b", "x", "z");
  }
  public async down(q: QueryRunner): Promise<void> { await q.query(\`DROP TABLE "a"\`); await q.dropTable("b"); }
}`),
      ),
    ).toEqual([
      "a: id*:serial name?:character varying(20) b_id?:integer [b_id>b.id]",
      "b: id*:int z?:text y:varchar [z>a.id]",
    ]);
  });
  it("Knex", () => {
    expect(
      cols(
        steps(
          `exports.up = (knex) => knex.schema.createTable("u", (t) => {
  t.increments("id");
  t.string("email").notNullable().unique();
  t.integer("org_id").references("id").inTable("orgs");
  t.timestamps();
}).alterTable("u", (t) => { t.dropColumn("email"); t.text("bio"); });
exports.down = (knex) => knex.schema.dropTable("u");`,
          "db/migrations/1.js",
        ),
      ),
    ).toEqual([
      "u: id*:bigint org_id?:integer created_at?:timestamp updated_at?:timestamp bio?:text [org_id>orgs.id]",
    ]);
  });
  it("Sequelize", () => {
    expect(
      cols(
        steps(
          `module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable("u", { id: { type: Sequelize.INTEGER, primaryKey: true }, org: { type: Sequelize.INTEGER, references: { model: "orgs", key: "id" } } });
    await queryInterface.addColumn("u", "age", { type: Sequelize.INTEGER, allowNull: false });
    await queryInterface.removeColumn("u", "org");
  },
  async down(queryInterface) { await queryInterface.dropTable("u"); }
};`,
          "migrations/1.js",
        ),
      ),
    ).toEqual(["u: id*:integer age:integer"]);
  });
  it("Alembic", () => {
    expect(
      cols(
        steps(
          `revision = "ab12"
def upgrade():
    op.create_table("u", sa.Column("id", sa.Integer(), nullable=False), sa.Column("org_id", sa.Integer()), sa.PrimaryKeyConstraint("id"), sa.ForeignKeyConstraint(["org_id"], ["orgs.id"]))
    op.add_column("u", sa.Column("age", sa.Integer(), nullable=False))
    op.alter_column("u", "age", new_column_name="years")
def downgrade():
    op.drop_table("u")
`,
          "alembic/versions/ab12.py",
        ),
      ),
    ).toEqual([
      "u: id*:integer org_id?:integer years:integer [org_id>orgs.id]",
    ]);
  });
  it("Rails", () => {
    expect(
      cols(
        steps(
          `class A < ActiveRecord::Migration[7.1]
  def change
    create_table :posts do |t|
      t.references :user, null: false, foreign_key: true
      t.string :title
      t.timestamps
    end
    add_column :posts, :body, :text
    rename_column :posts, :title, :headline
  end
end`,
          "db/migrate/20240101000000_a.rb",
        ),
      ),
    ).toEqual([
      "posts: id*:bigint user_id:bigint headline?:string created_at:timestamp updated_at:timestamp body?:text [user_id>users.id]",
    ]);
  });
  it("SQL with names in every form of quotes, and what is not a column", () => {
    const place = () => ({ file: "a.sql", line: 1 });
    expect(columnSpec('"primary" text NOT NULL')).toEqual({
      name: "primary",
      type: "text",
      nullable: false,
    });
    expect(columnSpec("PRIMARY KEY (a, b)")).toBeUndefined();
    expect(columnSpec("n numeric(10, 2) DEFAULT 1")).toMatchObject({
      type: "numeric(10, 2)",
      nullable: true,
    });
    expect(
      cols(
        fold(
          sqlChanges(
            "CREATE TABLE `x`.[y] (a int, b int REFERENCES z (id), PRIMARY KEY (a)); CREATE TEMP TABLE t (a int); DROP TABLE IF EXISTS nothing; ALTER TABLE y RENAME TO w; ALTER TABLE w RENAME COLUMN b TO c;",
            place,
          ),
        ),
      ),
    ).toEqual(["w: a*:int c?:int [c>z.id]"]);
  });
  it("tables in SQL, without those that the statement makes itself", () => {
    expect(
      tablesIn(
        'WITH recent AS (SELECT * FROM orders) SELECT * FROM recent r JOIN public."Users" u ON true',
      ),
    ).toEqual([
      { table: "orders", verb: "SELECT" },
      { table: "Users", verb: "SELECT" },
    ]);
    expect(tablesIn("INSERT INTO log (a) SELECT a FROM src")).toEqual([
      { table: "log", verb: "INSERT" },
      { table: "src", verb: "SELECT" },
    ]);
    expect(tablesIn("DELETE FROM x WHERE id = 1")).toEqual([
      { table: "x", verb: "DELETE" },
    ]);
    expect(
      tablesIn(
        "SELECT extract(year FROM created_at) FROM generate_series(1, 2)",
      ),
    ).toEqual([{ table: "created_at", verb: "SELECT" }]);
    expect(tablesIn("Please choose from the list")).toEqual([]);
  });
  it("fields of plain types", () => {
    expect(
      typeFields(
        "export interface A { id: number; b?: { c: string }; readonly d: string }",
        "A",
        "a.ts",
      ),
    ).toEqual(["id", "b", "d"]);
    expect(
      typeFields(
        'type User struct {\n\tID int64 `json:"i" db:"id"`\n\tFullName string `db:"full_name"`\n}',
        "User",
        "a.go",
      ),
    ).toEqual(["id", "full_name"]);
    expect(
      typeFields(
        "class User(BaseModel):\n    id: int\n    name: str = ''\n",
        "User",
        "a.py",
      ),
    ).toEqual(["id", "name"]);
  });
});
