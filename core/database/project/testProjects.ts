import * as fs from "node:fs";
import * as path from "node:path";

export type Files = Record<string, string>;
export function writeFiles(dir: string, files: Files) {
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
}

/** The tables that every project here is about. `ord_hdr` has no foreign key to `prod_ref` on purpose. */
export const LEGACY: string[] = [
  `CREATE TABLE usr_acc (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, full_name TEXT, created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
  `CREATE TABLE prod_ref (id INTEGER PRIMARY KEY, sku TEXT NOT NULL, title TEXT NOT NULL, category TEXT)`,
  `CREATE TABLE ord_hdr (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES usr_acc(id), status TEXT NOT NULL, total_amount NUMERIC(12,2) NOT NULL, placed_at TIMESTAMP)`,
  `CREATE TABLE ord_item (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES ord_hdr(id), prod_id INTEGER NOT NULL, quantity INTEGER NOT NULL, unit_price NUMERIC(12,2) NOT NULL)`,
  `CREATE TABLE old_stats (day DATE, visits INTEGER)`,
];

export const TYPEORM: Files = {
  "src/entities/base.ts": `import { PrimaryGeneratedColumn, CreateDateColumn } from "typeorm";
export abstract class BaseRow {
  @PrimaryGeneratedColumn()
  id: number;
}
`,
  "src/entities/user-account.entity.ts": `import { Entity, Column, OneToMany, CreateDateColumn } from "typeorm";
import { BaseRow } from "./base";
import { Order } from "./order.entity";

@Entity({ name: "usr_acc" })
export class UserAccount extends BaseRow {
  // @Column() left: string;
  @Column({ unique: true })
  email: string;

  @Column({ name: "full_name", type: "varchar", nullable: true })
  fullName?: string | null;

  @CreateDateColumn({ name: "created_at" })
  createdAt: Date;

  @OneToMany(() => Order, (o) => o.user)
  orders: Order[];

  get label() { return this.fullName ?? this.email; }
}
`,
  "src/entities/order.entity.ts": `import { Entity, Column, ManyToOne, JoinColumn, OneToMany } from "typeorm";
import { BaseRow } from "./base";
import { UserAccount } from "./user-account.entity";
import { OrderItem } from "./order-item.entity";

export enum OrderStatus { New = "new", Paid = "paid" }

@Entity("ord_hdr")
export class Order extends BaseRow {
  @ManyToOne(() => UserAccount, (u) => u.orders, { nullable: false })
  @JoinColumn({ name: "user_id" })
  user: UserAccount;

  @Column({ type: "enum", enum: OrderStatus, default: OrderStatus.New })
  status: OrderStatus;

  @Column({ name: "total_amount", type: "numeric", precision: 12, scale: 2 })
  total: string;

  @Column({ name: "placed_at", type: "timestamp", nullable: true })
  placedAt: Date | null;

  @OneToMany(() => OrderItem, (i) => i.order)
  items: OrderItem[];
}
`,
  "src/entities/order-item.entity.ts": `import { Entity, Column, ManyToOne, JoinColumn } from "typeorm";
import { BaseRow } from "./base";
import { Order } from "./order.entity";
import { Product } from "./product.entity";

@Entity({ name: "ord_item" })
export class OrderItem extends BaseRow {
  @ManyToOne(() => Order, (o) => o.items)
  @JoinColumn({ name: "order_id" })
  order: Order;

  @ManyToOne("Product")
  @JoinColumn({ name: "prod_id", referencedColumnName: "id" })
  product: Product;

  @Column("int")
  quantity: number;

  @Column("numeric", { name: "unit_price", precision: 12, scale: 2 })
  unitPrice: string;
}
`,
  "src/entities/product.entity.ts": `import { Entity, Column } from "typeorm";
import { BaseRow } from "./base";

@Entity("prod_ref")
export class Product extends BaseRow {
  @Column() sku: string;
  @Column() title: string;
  @Column({ nullable: true }) category?: string;
}
`,
  "src/orders/orders.service.ts": `import { Repository } from "typeorm";
import { Order } from "../entities/order.entity";
export class OrdersService {
  constructor(private readonly orders: Repository<Order>) {}
  monthly() {
    return this.orders.query("SELECT date_trunc('month', placed_at) AS m, sum(total_amount) FROM ord_hdr GROUP BY 1");
  }
}
`,
  "src/orders/orders.service.spec.ts": `import { Order } from "../entities/order.entity";
import { OrdersService } from "./orders.service";
it("sums", () => { new OrdersService({} as any); });
`,
  "package.json": `{"dependencies":{"typeorm":"0.3.20"}}`,
};

export const PRISMA: Files = {
  "prisma/schema.prisma": `datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}
enum Status { NEW PAID }
model UserAccount {
  id        Int      @id @default(autoincrement())
  email     String   @unique
  fullName  String?  @map("full_name")
  createdAt DateTime @default(now()) @map("created_at")
  orders    Order[]
  @@map("usr_acc")
}
model Order {
  id       Int         @id
  userId   Int         @map("user_id")
  user     UserAccount @relation(fields: [userId], references: [id])
  status   Status      // new or paid
  total    Decimal     @map("total_amount") @db.Decimal(12, 2)
  placedAt DateTime?   @map("placed_at")
  @@map("ord_hdr")
}
`,
};

export const DRIZZLE: Files = {
  "src/schema.ts": `import { pgTable, serial, text, integer, numeric, timestamp, pgSchema } from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
export const accounts = pgTable("usr_acc", {
  id: serial("id").primaryKey(),
  email: text("email").notNull().unique(),
  fullName: text("full_name"),
  createdAt: timestamp("created_at", { withTimezone: false }).notNull().defaultNow(),
});
export const orders = pgTable("ord_hdr", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => accounts.id, { onDelete: "cascade" }),
  status: text("status").notNull(),
  total: numeric("total_amount", { precision: 12, scale: 2 }).notNull(),
  placedAt: timestamp("placed_at"),
}, (t) => [index("i").on(t.userId)]);
export const accountRelations = relations(accounts, ({ many }) => ({ orders: many(orders) }));
`,
};

export const SEQUELIZE: Files = {
  "models/index.js": `const { Sequelize, DataTypes } = require("sequelize");
const sequelize = new Sequelize(process.env.DATABASE_URL);
const Account = sequelize.define("Account", {
  email: { type: DataTypes.STRING, allowNull: false, unique: true },
  fullName: { type: DataTypes.STRING, field: "full_name" },
}, { tableName: "usr_acc", timestamps: false });
class Order extends Model {}
Order.init({
  status: DataTypes.STRING,
  totalAmount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
}, { sequelize, modelName: "Order", tableName: "ord_hdr", underscored: true });
Order.belongsTo(Account, { foreignKey: "user_id", as: "buyer" });
Account.hasMany(Order, { foreignKey: "user_id" });
`,
};

export const SQLALCHEMY: Files = {
  "app/models.py": `from sqlalchemy import Column, ForeignKey, Integer, Numeric, String, DateTime
from sqlalchemy.orm import relationship, Mapped, mapped_column
from .db import Base

class IdMixin:
    id = Column(Integer, primary_key=True)

class UserAccount(IdMixin, Base):
    """An account.  # not a comment"""
    __tablename__ = "usr_acc"
    email = Column(String(200), nullable=False, unique=True)  # the login
    full_name: Mapped[str | None] = mapped_column()
    created_at = Column(DateTime, nullable=False)
    orders = relationship("Order", back_populates="user")

class Order(IdMixin, Base):
    __tablename__ = "ord_hdr"
    user_id = Column(Integer, ForeignKey("usr_acc.id"), nullable=False)
    status = Column(String, nullable=False)
    total = Column("total_amount", Numeric(12, 2), nullable=False)
    placed_at = Column(DateTime)
    user = relationship("UserAccount", back_populates="orders")
`,
};

export const DJANGO: Files = {
  "shop/models.py": `from django.db import models

class Stamped(models.Model):
    created_at = models.DateTimeField(auto_now_add=True)
    class Meta:
        abstract = True

class UserAccount(Stamped):
    email = models.EmailField(unique=True)
    full_name = models.CharField(max_length=200, null=True)
    class Meta:
        db_table = "usr_acc"

class Order(models.Model):
    user = models.ForeignKey(UserAccount, on_delete=models.CASCADE)
    status = models.CharField(max_length=20)
    total = models.DecimalField(db_column="total_amount", max_digits=12, decimal_places=2)
    placed_at = models.DateTimeField(null=True)
    class Meta:
        db_table = 'ord_hdr'

class Coupon(models.Model):
    code = models.CharField(max_length=20)
`,
};

export const EF: Files = {
  "Data/Shop.cs": `using System.ComponentModel.DataAnnotations.Schema;
public class ShopContext : DbContext {
  public DbSet<UserAccount> Accounts { get; set; }
  public DbSet<Order> Orders { get; set; }
  protected override void OnModelCreating(ModelBuilder b) {
    b.Entity<Order>(e => { e.ToTable("ord_hdr"); e.Property(x => x.Total).HasColumnName("total_amount"); });
  }
}
[Table("usr_acc")]
public class UserAccount {
  public int Id { get; set; }
  [Required] public string Email { get; set; }
  [Column("full_name")] public string? FullName { get; set; }
  public List<Order> Orders { get; set; }
}
public class Order {
  public int Id { get; set; }
  [Column("user_id")] public int UserId { get; set; }
  public UserAccount User { get; set; }
  public decimal Total { get; set; }
}
`,
};

export const JPA: Files = {
  "src/main/java/shop/Order.java": `package shop;
import jakarta.persistence.*;
@Entity
@Table(name = "ord_hdr", schema = "public")
public class Order {
  @Id @GeneratedValue(strategy = GenerationType.IDENTITY)
  private Long id;
  @ManyToOne(fetch = FetchType.LAZY)
  @JoinColumn(name = "user_id", nullable = false)
  private UserAccount user;
  @Column(name = "total_amount", nullable = false)
  private BigDecimal total;
  private String status;
  private LocalDateTime placedAt;
  @OneToMany(mappedBy = "order")
  private List<OrderItem> items = new ArrayList<>();
  public Long getId() { return id; }
}
`,
  "src/main/java/shop/UserAccount.java": `package shop;
@Entity
@Table(name = "usr_acc")
public class UserAccount {
  @Id private Long id;
  @Column(unique = true) private String email;
  @Transient private String cached;
}
`,
};

export const LARAVEL: Files = {
  "app/Models/Order.php": `<?php
namespace App\\Models;
class Order extends Model {
    protected $table = 'ord_hdr';
    public function user() { return $this->belongsTo(UserAccount::class, 'user_id'); }
    public function items() { return $this->hasMany(OrderItem::class); }
}
`,
  "app/Models/UserAccount.php": `<?php
class UserAccount extends Authenticatable { protected $table = "usr_acc"; }
`,
  "database/migrations/2024_01_01_000000_create_usr_acc.php": `<?php
return new class extends Migration {
    public function up(): void {
        Schema::create('usr_acc', function (Blueprint $table) {
            $table->id();
            $table->string('email')->unique();
            $table->string('full_name')->nullable();
            $table->timestamp('created_at');
        });
        Schema::create('ord_hdr', function (Blueprint $table) {
            $table->id();
            $table->foreignId('user_id')->constrained('usr_acc');
            $table->string('status');
            $table->decimal('total_amount', 12, 2);
            $table->timestamp('placed_at')->nullable();
        });
    }
    public function down(): void { Schema::dropIfExists('usr_acc'); }
};
`,
};

export const RAILS: Files = {
  "app/models/order.rb": `class Order < ApplicationRecord
  self.table_name = "ord_hdr"
  belongs_to :user, class_name: "UserAccount"
  has_many :order_items
end
`,
  "app/models/user_account.rb": `class UserAccount < ApplicationRecord
  self.table_name = "usr_acc"
end
`,
  "db/schema.rb": `ActiveRecord::Schema[7.1].define(version: 2024_01_01_000000) do
  create_table "usr_acc", force: :cascade do |t|
    t.string "email", null: false
    t.string "full_name"
    t.datetime "created_at", null: false
  end
  create_table "ord_hdr", force: :cascade do |t|
    t.bigint "user_id", null: false
    t.string "status", null: false
    t.decimal "total_amount", precision: 12, scale: 2, null: false
    t.datetime "placed_at"
    t.index ["user_id"], name: "i"
  end
  add_foreign_key "ord_hdr", "usr_acc", column: "user_id"
end
`,
};

/** No library: SQL in the source, types by hand, SQL files that make the tables. */
export const RAW: Files = {
  "sql/001_init.sql": `-- accounts
CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT, country TEXT, password_hash TEXT, created_at DATE
);
CREATE TABLE products (id INTEGER PRIMARY KEY, sku TEXT UNIQUE, name TEXT NOT NULL, price NUMERIC(10,2) NOT NULL);
CREATE TABLE orders (
  id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('new','paid','sent')),
  ordered_at DATE NOT NULL,
  CONSTRAINT fk FOREIGN KEY (customer_id) REFERENCES customers (id)
);
`,
  "sql/002_coupon.sql": `ALTER TABLE orders ADD COLUMN coupon TEXT;
ALTER TABLE products ADD COLUMN weight_kg NUMERIC;`,
  "src/types.ts": `export interface Customer { id: number; name: string; email: string | null; country?: string }
export interface Review { title: string; nested: { stars: number } }
`,
  "src/orders.ts": `import type { Customer } from "./types";
export interface Order { id: number; customerId: number; status: "new" | "paid"; orderedAt: string }
export const paidOrders = (db: any, c: Customer) =>
  db.all(\`SELECT o.* FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.status = 'paid' AND c.id = ?\`, [c.id]);
export const note = "Select a customer from the list to update it";
`,
};
