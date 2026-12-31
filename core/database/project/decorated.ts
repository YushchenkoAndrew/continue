/** Models that are classes with decorators or annotations: TypeORM, sequelize-typescript, JPA. */
import {
  camel,
  closing,
  entriesOf,
  isFalse,
  isTrue,
  lineOf,
  literal,
  Piece,
  pieces,
  plural,
  snake,
} from "./text";
import type {
  ProjectField,
  ProjectModel,
  ProjectRelation,
  Technology,
} from "./types";

interface Decorator {
  name: string;
  args: Piece[];
}
interface Member {
  decorators: Decorator[];
  name: string;
  type: string;
  at: number;
}
export interface ClassBlock {
  name: string;
  parent?: string;
  at: number;
  decorators: Decorator[];
  members: Member[];
  deprecated: boolean;
}

/** Decorators from `at`, and the place behind them. */
function decoratorsAt(
  text: string,
  at: number,
): { list: Decorator[]; end: number } {
  const list: Decorator[] = [];
  let i = at;
  for (;;) {
    const m = /\s*@([\w.]+)/y;
    m.lastIndex = i;
    const d = m.exec(text);
    if (!d) return { list, end: i };
    i = m.lastIndex;
    let args: Piece[] = [];
    const open = /\s*\(/y;
    open.lastIndex = i;
    if (open.exec(text)) {
      const close = closing(text, open.lastIndex - 1);
      if (close < 0) return { list, end: i };
      args = pieces(text, open.lastIndex, close);
      i = close + 1;
    }
    list.push({ name: d[1].split(".").at(-1)!, args });
  }
}

const TS_MEMBER =
  /\s*(?:(?:public|private|protected|readonly|declare|static|override)\s+)*([\w$]+)\s*[?!]?\s*:\s*([^;=\n{]+|\{)/y;
const JAVA_MEMBER =
  /\s*(?:(?:public|private|protected|final|static|transient|lateinit|override|open|internal)\s+)*(?:(?:va[lr])\s+(\w+)\s*:\s*([\w<>?., ]+)|([\w.]+(?:\s*<[^;=(){}]*>)?(?:\[\])?)\s+(\w+)\s*(?=[;=]))/y;

/** Behind `<T extends { a: string }>`, if that is what stands here. */
function afterTypes(text: string, at: number): number {
  if (text[at] !== "<") return at;
  let depth = 0;
  for (let i = at; i < Math.min(text.length, at + 2000); i++) {
    if (text[i] === "<") depth++;
    else if (text[i] === ">" && text[i - 1] !== "=" && --depth === 0)
      return i + 1 + /^\s*/.exec(text.slice(i + 1, i + 200))![0].length;
  }
  return at;
}

/** Classes with what is decorated in them. `original` has the comments, for @deprecated. */
export function classesOf(
  text: string,
  original: string,
  java: boolean,
): ClassBlock[] {
  const out: ClassBlock[] = [];
  const re = /\bclass\s+([\w$]+)\s*/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    let from = afterTypes(text, m.index + m[0].length);
    const inner: [number, number][] = [];
    // Kotlin has its members between round brackets as well
    if (text[from] === "(") {
      const close = closing(text, from);
      if (close < 0) continue;
      inner.push([from + 1, close]);
      from = close + 1;
    }
    const open = text.indexOf("{", from);
    const head = text.slice(from, open < 0 ? from + 200 : open);
    if (open >= 0 && !/[;}]/.test(head)) {
      const close = closing(text, open);
      if (close > 0) inner.push([open + 1, close]);
    }
    if (inner.length === 0) continue;
    const parent = /(?:extends|:)\s+([\w$.]+)/.exec(head)?.[1];
    // back over modifiers and decorators to the end of what was before
    const before = beginOf(text, m.index);
    const lead = original.slice(before, m.index);
    out.push({
      name: m[1],
      ...(parent && { parent: parent.split(".").at(-1) }),
      at: m.index,
      decorators: decoratorsAt(text, before).list,
      members: inner.flatMap(([a, b]) => membersOf(text, a, b, java)),
      deprecated: /@deprecated\b/i.test(lead),
    });
    re.lastIndex = Math.max(re.lastIndex, inner.at(-1)![1]);
  }
  return out;
}

function beginOf(text: string, at: number): number {
  // the last end of a statement at the level of the file, not inside of a decorator
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    const c = text[i];
    if (c === ")" || c === "}" || c === "]") {
      if (depth === 0 && c === "}") {
        // the end of the class before, or of an object in a decorator: that has a ) behind it
        return i + 1;
      }
      depth++;
    } else if (c === "(" || c === "{" || c === "[") depth--;
    else if (c === ";" && depth === 0) return i + 1;
    if (depth < 0) return i + 1;
    if (depth === 0 && c === "\n") {
      const line = text.slice(text.lastIndexOf("\n", i - 1) + 1, i).trim();
      if (/^(import|from|package)\b/.test(line)) return i + 1;
    }
  }
  return 0;
}

function membersOf(
  text: string,
  from: number,
  to: number,
  java: boolean,
): Member[] {
  const out: Member[] = [];
  let i = from;
  while (i < to) {
    const c = text[i];
    if (c === "@") {
      const { list, end } = decoratorsAt(text, i);
      const re = java ? JAVA_MEMBER : TS_MEMBER;
      re.lastIndex = end;
      const m = re.exec(text);
      if (m && re.lastIndex <= to + 1) {
        const [name, type] = java
          ? m[1]
            ? [m[1], m[2]]
            : [m[4], m[3]]
          : [m[1], m[2]];
        out.push({
          decorators: list,
          name,
          type: type.trim(),
          at: end + m[0].search(/\S/),
        });
        i = re.lastIndex;
      } else i = Math.max(end, i + 1);
    } else if (c === "{" || c === "(") {
      const close = closing(text, i);
      i = close < 0 ? to : close + 1;
    } else if (c === '"' || c === "'" || c === "`") {
      const close = text.indexOf(c, i + 1);
      i = close < 0 ? to : close + 1;
    } else i++;
  }
  return out;
}

const target = (args: Piece[]): string | undefined => {
  const a = args[0]?.text ?? "";
  return (
    /=>\s*([\w$]+)/.exec(a)?.[1] ?? literal(a) ?? /^([A-Z][\w$]*)$/.exec(a)?.[1]
  );
};
/** The type that a language gives, for a column that has none of its own. */
const plainType = (t: string) => {
  const x = t
    .replace(/\s*\|\s*(null|undefined)/g, "")
    .replace(/\?$/, "")
    .trim();
  return (
    {
      string: "text",
      number: "number",
      boolean: "boolean",
      Date: "timestamp",
      bigint: "bigint",
      Buffer: "bytes",
    }[x] ??
    {
      String: "text",
      Integer: "integer",
      int: "integer",
      Int: "integer",
      Long: "bigint",
      long: "bigint",
      BigDecimal: "numeric",
      Double: "double",
      double: "double",
      Boolean: "boolean",
      LocalDate: "date",
      LocalDateTime: "timestamp",
      Instant: "timestamp",
      OffsetDateTime: "timestamp",
      UUID: "uuid",
    }[x]
  );
};

const TYPEORM_COLUMN =
  /^(Column|PrimaryColumn|PrimaryGeneratedColumn|CreateDateColumn|UpdateDateColumn|DeleteDateColumn|VersionColumn|ViewColumn|ObjectIdColumn|Generated)$/;
const RELATION: Record<string, ProjectRelation["kind"]> = {
  ManyToOne: "many-to-one",
  OneToMany: "one-to-many",
  OneToOne: "one-to-one",
  ManyToMany: "many-to-many",
  BelongsTo: "many-to-one",
  HasMany: "one-to-many",
  HasOne: "one-to-one",
  BelongsToMany: "many-to-many",
};

export interface Naming {
  /** The project has a strategy that writes names with underscores. */
  snake: boolean;
}

/** One member of a TypeORM or sequelize-typescript class. */
function typescriptMember(
  m: Member,
  file: string,
  text: string,
  naming: Naming,
  sequelize: boolean,
): { field?: ProjectField; relation?: ProjectRelation; open?: string } {
  const at = { file, line: lineOf(text, m.at) };
  const rule = (n: string) => (naming.snake ? snake(n) : n);
  const find = (...n: string[]) => m.decorators.find((d) => n.includes(d.name));
  const rel = m.decorators.find((d) => RELATION[d.name]);
  if (rel) {
    const to = target(rel.args);
    if (!to) return {};
    const kind = RELATION[rel.name];
    const join = find("JoinColumn");
    const own = kind === "many-to-one" || (kind === "one-to-one" && !!join);
    const joins = (
      join?.args[0]?.text.startsWith("[")
        ? pieces(join.args[0].text.slice(1, -1))
        : (join?.args.slice(0, 1) ?? [])
    )
      .map((p) => literal(entriesOf(p).get("name")?.text))
      .filter((n): n is string => !!n);
    const key = sequelize
      ? (literal(rel.args[1]?.text) ??
        literal(entriesOf(rel.args[1]).get("foreignKey")?.text))
      : undefined;
    const declared = joins.length > 0 ? joins : key ? [key] : [];
    const table = literal(
      entriesOf(find("JoinTable")?.args[0]).get("name")?.text,
    );
    return {
      relation: {
        name: m.name,
        to,
        kind,
        ...at,
        ...(own && {
          columns:
            declared.length > 0 ? declared : [rule(camel(`${m.name}_id`))],
          columnsBy:
            declared.length > 0 ? ("declared" as const) : ("rule" as const),
        }),
        ...(table && { through: table }),
      },
    };
  }
  const col = m.decorators.find((d) => TYPEORM_COLUMN.test(d.name));
  if (!col) return {};
  // a class of its own whose columns are put into this table
  if (
    /^\(?\s*\w*\s*\)?\s*=>/.test(col.args[0]?.text ?? "") &&
    !/=>\s*(String|Number|Date|Boolean)\b/.test(col.args[0].text)
  )
    return { open: `${m.name} is an embedded class` };
  const objects = col.args.map((a) =>
    entriesOf(a.text.startsWith("{") ? a : undefined),
  );
  const get = (k: string) =>
    objects.map((o) => o.get(k)?.text).find((v) => v !== undefined);
  const name = literal(get("name")) ?? literal(get("field"));
  const own =
    literal(col.args[0]?.text) ??
    literal(get("type")) ??
    /DataType\.(\w+)/.exec(get("type") ?? col.args[0]?.text ?? "")?.[1];
  const date = /DateColumn$/.test(col.name);
  const type =
    col.name === "PrimaryGeneratedColumn"
      ? own === "uuid"
        ? "uuid"
        : (literal(get("type")) ?? "integer")
      : date
        ? (own ?? "timestamp")
        : (own ?? plainType(m.type));
  const key =
    /^Primary/.test(col.name) ||
    !!find("PrimaryKey") ||
    isTrue(get("primary")) ||
    isTrue(get("primaryKey"));
  const nullable = get("nullable") ?? get("allowNull");
  return {
    field: {
      name: m.name,
      column: name ?? rule(m.name),
      columnBy: name ? "declared" : "rule",
      ...(type && { type: `${type}${isTrue(get("array")) ? "[]" : ""}` }),
      ...(key
        ? { key: true, nullable: false }
        : isTrue(nullable) || col.name === "DeleteDateColumn"
          ? { nullable: true }
          : isFalse(nullable) || !sequelize
            ? { nullable: false }
            : {}),
      ...((isTrue(get("unique")) || !!find("Unique")) && { unique: true }),
      ...at,
    },
  };
}

function javaMember(m: Member, file: string, text: string) {
  const at = { file, line: lineOf(text, m.at) };
  const find = (n: string) => m.decorators.find((d) => d.name === n);
  const arg = (d: Decorator | undefined, k: string) =>
    entriesOf(d && { text: d.args.map((a) => a.text).join(", "), at: 0 }).get(k)
      ?.text;
  if (find("Transient")) return {};
  const rel = m.decorators.find((d) => RELATION[d.name]);
  if (rel) {
    const kind = RELATION[rel.name];
    const to =
      /<\s*(?:out\s+)?([\w.]+)\s*>/.exec(m.type)?.[1] ??
      m.type.replace(/[?\s].*$/, "");
    const join = find("JoinColumn");
    const name = literal(arg(join, "name"));
    const table = literal(arg(find("JoinTable"), "name"));
    const own = kind === "many-to-one" || (kind === "one-to-one" && !!join);
    return {
      relation: {
        name: m.name,
        to: to.split(".").at(-1)!,
        kind,
        ...at,
        ...(own && {
          columns: [name ?? `${snake(m.name)}_id`],
          columnsBy: name ? ("declared" as const) : ("rule" as const),
        }),
        ...(table && { through: table }),
      },
    };
  }
  const col = find("Column");
  if (find("Embedded") || find("EmbeddedId"))
    return { open: `${m.name} is an embedded class` };
  const key = !!find("Id");
  const name = literal(arg(col, "name"));
  const type = plainType(m.type);
  const nullable = arg(col, "nullable");
  return {
    field: {
      name: m.name,
      column: name ?? snake(m.name),
      columnBy: name ? ("declared" as const) : ("rule" as const),
      ...(type && { type }),
      ...(key
        ? { key: true, nullable: false }
        : isFalse(nullable)
          ? { nullable: false }
          : {}),
      ...(isTrue(arg(col, "unique")) && { unique: true }),
      ...at,
    },
  };
}

/** Classes that are no tables themselves but give their columns to those that extend them. */
export type Bases = Map<
  string,
  { fields: ProjectField[]; relations: ProjectRelation[]; parent?: string }
>;

export function decoratedModels(
  text: string,
  original: string,
  file: string,
  naming: Naming,
): { models: (ProjectModel & { parent?: string })[]; bases: Bases } {
  const java = /\.(java|kt)$/.test(file);
  const models: (ProjectModel & { parent?: string })[] = [];
  const bases: Bases = new Map();
  for (const c of classesOf(text, original, java)) {
    const find = (n: string) => c.decorators.find((d) => d.name === n);
    const entity = find("Entity");
    const table = find("Table");
    const isEntity = java
      ? !!entity
      : !!entity || !!find("ViewEntity") || !!table;
    const sequelize = !java && !entity && !!table;
    const members = java
      ? // in JPA a field without an annotation is a column too
        [
          ...c.members,
          ...(isEntity || find("MappedSuperclass") ? plainJava(text, c) : []),
        ]
      : c.members;
    const got = members.map((m) =>
      java
        ? javaMember(m, file, text)
        : typescriptMember(m, file, text, naming, sequelize),
    );
    const fields = got.flatMap((g) =>
      "field" in g && g.field ? [g.field] : [],
    );
    const relations = got.flatMap((g) =>
      "relation" in g && g.relation ? [g.relation as ProjectRelation] : [],
    );
    const open = got
      .map((g) => ("open" in g ? (g as { open?: string }).open : undefined))
      .find(Boolean);
    if (!isEntity) {
      if (fields.length + relations.length > 0)
        bases.set(c.name, {
          fields,
          relations,
          ...(c.parent && { parent: c.parent }),
        });
      continue;
    }
    const args = java
      ? { text: (table?.args ?? []).map((a) => a.text).join(", "), at: 0 }
      : ((entity ?? find("ViewEntity") ?? table)?.args.find((a) =>
          a.text.startsWith("{"),
        ) ?? undefined);
    const o = entriesOf(args);
    const declared =
      literal((entity ?? find("ViewEntity") ?? table)?.args[0]?.text) ??
      literal(o.get(java || entity ? "name" : "tableName")?.text);
    const name = java ? literal(o.get("name")?.text) : declared;
    const schema = literal(o.get("schema")?.text);
    const technology: Technology = java
      ? "Hibernate/JPA"
      : sequelize
        ? "Sequelize"
        : "TypeORM";
    models.push({
      name: c.name,
      technology,
      tables: name
        ? [name]
        : sequelize
          ? [plural(c.name), snake(plural(c.name))]
          : java
            ? [snake(c.name), c.name]
            : [snake(c.name)],
      tableBy: name ? "declared" : "rule",
      ...(schema && { schema }),
      fields,
      relations,
      ...(open && { partial: open }),
      ...(c.deprecated && { deprecated: true }),
      ...(c.parent && { parent: c.parent }),
      file,
      line: lineOf(text, c.at),
    });
  }
  return { models, bases };
}

function plainJava(text: string, c: ClassBlock): Member[] {
  const open = text.indexOf("{", c.at);
  const close = open < 0 ? -1 : closing(text, open);
  if (close < 0) return [];
  const known = new Set(c.members.map((m) => m.name));
  const out: Member[] = [];
  const re =
    /(?:^|[;{}])\s*(?:private|protected)\s+(?:final\s+)?([\w.]+(?:<[^;=(){}]*>)?)\s+(\w+)\s*(?=[;=])/g;
  const body = text.slice(open, close);
  for (let m = re.exec(body); m; m = re.exec(body)) {
    re.lastIndex--;
    if (!known.has(m[2]) && !/^(List|Set|Map|Collection)\b/.test(m[1]))
      out.push({
        decorators: [],
        name: m[2],
        type: m[1],
        at: open + m.index + m[0].length - m[2].length,
      });
  }
  return out;
}
