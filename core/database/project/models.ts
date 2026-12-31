/** Models of the other libraries. Each reads the text of one file; nothing is run. */
import {
  calls,
  camel,
  closing,
  entriesOf,
  isFalse,
  isTrue,
  lineOf,
  literal,
  named,
  Piece,
  pieces,
  plural,
  singular,
  snake,
} from "./text";
import type {
  ProjectField,
  ProjectModel,
  ProjectRelation,
  Technology,
} from "./types";

/** `maybe`: only if the class it extends is a model. */
type Found = ProjectModel & { parent?: string; maybe?: boolean };

// ------------------------------------------------------------------ Prisma

export function prismaModels(text: string, file: string): Found[] {
  const names = new Set(
    [...text.matchAll(/^\s*model\s+(\w+)\s*\{/gm)].map((m) => m[1]),
  );
  const out: Found[] = [];
  for (const m of text.matchAll(/^\s*(model|view)\s+(\w+)\s*\{/gm)) {
    const open = m.index! + m[0].length - 1;
    const close = closing(text, open);
    if (close < 0) continue;
    const body = text.slice(open + 1, close);
    const map = /@@map\(\s*(?:name:\s*)?"([^"]+)"/.exec(body)?.[1];
    const ids =
      /@@id\(\s*(?:fields:\s*)?\[([^\]]+)\]/
        .exec(body)?.[1]
        .split(",")
        .map((s) => s.trim()) ?? [];
    const schema = /@@schema\(\s*"([^"]+)"/.exec(body)?.[1];
    const fields: ProjectField[] = [];
    const pending: { r: ProjectRelation; keys?: string[] }[] = [];
    let at = open + 1;
    for (const line of body.split("\n")) {
      const here = at;
      at += line.length + 1;
      const f = /^\s*(\w+)\s+(\w+)(\[\])?(\?)?(.*)$/.exec(line);
      if (!f || line.trim().startsWith("@@")) continue;
      const [, name, type, list, optional, rest] = f;
      const place = { file, line: lineOf(text, here + line.search(/\S/)) };
      if (names.has(type)) {
        const keys = /fields:\s*\[([^\]]+)\]/
          .exec(rest)?.[1]
          .split(",")
          .map((s) => s.trim());
        pending.push({
          r: {
            name,
            to: type,
            kind: list ? "one-to-many" : keys ? "many-to-one" : "one-to-one",
            ...place,
          },
          ...(keys && { keys }),
        });
        continue;
      }
      const own = /@map\(\s*(?:name:\s*)?"([^"]+)"/.exec(rest)?.[1];
      const db = /@db\.(\w+(?:\([^)]*\))?)/.exec(rest)?.[1];
      const key = /@id\b/.test(rest) || ids.includes(name);
      fields.push({
        name,
        column: own ?? name,
        columnBy: own ? "declared" : "rule",
        type: `${db ?? PRISMA[type] ?? type}${list ? "[]" : ""}`,
        nullable: !!optional && !key,
        ...(key && { key }),
        ...(/@unique\b/.test(rest) && { unique: true }),
        ...place,
      });
    }
    const relations = pending.map(({ r, keys }) =>
      keys
        ? {
            ...r,
            columns: keys.map(
              (k) => fields.find((x) => x.name === k)?.column ?? k,
            ),
            columnsBy: "declared" as const,
          }
        : r,
    );
    out.push({
      name: m[2],
      technology: "Prisma",
      tables: [map ?? m[2]],
      tableBy: map ? "declared" : "rule",
      ...(schema && { schema }),
      fields,
      relations,
      file,
      line: lineOf(text, m.index! + m[0].indexOf(m[1])),
    });
  }
  return out;
}
const PRISMA: Record<string, string> = {
  String: "text",
  Int: "integer",
  BigInt: "bigint",
  Float: "double",
  Decimal: "numeric",
  Boolean: "boolean",
  DateTime: "timestamp",
  Json: "json",
  Bytes: "bytes",
};

// ------------------------------------------------------------------ Drizzle

export function drizzleModels(text: string, file: string): Found[] {
  const out: Found[] = [];
  const schemas = new Map(
    [
      ...text.matchAll(
        /(?:const|let)\s+(\w+)\s*=\s*pgSchema\(\s*["'`]([^"'`]+)/g,
      ),
    ].map((m) => [m[1], m[2]]),
  );
  for (const c of calls(
    text,
    /(?:const|let)\s+(\w+)\s*=\s*(?:pgTable|sqliteTable|mysqlTable|(\w+)\.table|\w+Table)/,
  )) {
    const table = literal(c.args[0]?.text);
    if (!table || !c.args[1]) continue;
    const fields: ProjectField[] = [];
    const relations: ProjectRelation[] = [];
    for (const [name, v] of entriesOf(c.args[1])) {
      const m = /^(\w+)\s*(?:<[^>]*>)?\(/.exec(v.text);
      if (!m) continue;
      const close = closing(v.text, m[0].length - 1);
      const args = pieces(v.text, m[0].length, close);
      const own = literal(args[0]?.text);
      const rest = v.text.slice(close + 1);
      const place = { file, line: lineOf(text, v.at) };
      const ref =
        /\.references\(\s*\(\)(?:\s*:\s*\w+)?\s*=>\s*(\w+)\.(\w+)/.exec(rest);
      const key = /\.primaryKey\(/.test(rest);
      fields.push({
        name,
        column: own ?? name,
        columnBy: own ? "declared" : "rule",
        type: `${{ serial: "integer", bigserial: "bigint", varchar: "varchar" }[m[1]] ?? m[1]}${/\.array\(/.test(rest) ? "[]" : ""}`,
        nullable: !key && !/\.notNull\(/.test(rest) && !/serial/.test(m[1]),
        ...(key && { key }),
        ...(/\.unique\(/.test(rest) && { unique: true }),
        ...place,
      });
      if (ref)
        relations.push({
          name,
          to: ref[1],
          kind: "many-to-one",
          columns: [own ?? name],
          columnsBy: "declared",
          ...place,
        });
    }
    const schema = schemas.get(c.match[2]);
    out.push({
      name: c.name,
      technology: "Drizzle",
      tables: [table],
      tableBy: "declared",
      ...(schema && { schema }),
      fields,
      relations,
      file,
      line: lineOf(text, c.at),
    });
  }
  // relations(users, ({ one, many }) => ({ posts: many(posts) }))
  for (const c of calls(text, /\b(relations)/)) {
    const model = out.find((m) => m.name === c.args[0]?.text);
    const body = c.args[1]?.text ?? "";
    if (!model) continue;
    for (const r of body.matchAll(/(\w+)\s*:\s*(one|many)\(\s*(\w+)/g))
      if (!model.relations.some((x) => x.to === r[3] && r[2] === "one"))
        model.relations.push({
          name: r[1],
          to: r[3],
          kind: r[2] === "many" ? "one-to-many" : "one-to-one",
          file,
          line: lineOf(text, c.args[1].at + r.index!),
        });
  }
  return out;
}

// ------------------------------------------------------------------ Sequelize

const ASSOCIATION: Record<string, ProjectRelation["kind"]> = {
  belongsTo: "many-to-one",
  hasMany: "one-to-many",
  hasOne: "one-to-one",
  belongsToMany: "many-to-many",
};
export function sequelizeModels(text: string, file: string): Found[] {
  const out: Found[] = [];
  const add = (
    name: string,
    at: number,
    attrs: Piece | undefined,
    options: Piece | undefined,
  ) => {
    const o = entriesOf(options);
    const under = isTrue(o.get("underscored")?.text);
    const own = literal(o.get("tableName")?.text);
    const called = literal(o.get("modelName")?.text) ?? name;
    const fields: ProjectField[] = [];
    const relations: ProjectRelation[] = [];
    for (const [k, v] of entriesOf(attrs)) {
      const a = entriesOf(v.text.startsWith("{") ? v : undefined);
      const col = literal(a.get("field")?.text);
      const type = /DataTypes?\.(\w+)/.exec(a.get("type")?.text ?? v.text)?.[1];
      const key = isTrue(a.get("primaryKey")?.text);
      const place = { file, line: lineOf(text, v.at) };
      const column = col ?? (under ? snake(k) : k);
      fields.push({
        name: k,
        column,
        columnBy: col ? "declared" : "rule",
        ...(type && { type: type.toLowerCase() }),
        ...(key
          ? { key, nullable: false }
          : isFalse(a.get("allowNull")?.text)
            ? { nullable: false }
            : isTrue(a.get("allowNull")?.text)
              ? { nullable: true }
              : {}),
        ...(isTrue(a.get("unique")?.text) && { unique: true }),
        ...place,
      });
      const ref = entriesOf(a.get("references")).get("model")?.text;
      const to =
        literal(ref) ??
        /^(\w+)$/.exec(ref ?? "")?.[1] ??
        literal(
          entriesOf(entriesOf(a.get("references")).get("model")).get(
            "tableName",
          )?.text,
        );
      if (to)
        relations.push({
          name: k,
          to,
          kind: "many-to-one",
          columns: [column],
          columnsBy: "declared",
          ...place,
        });
    }
    const schema = literal(o.get("schema")?.text);
    const many = isTrue(o.get("freezeTableName")?.text)
      ? called
      : plural(called);
    out.push({
      name,
      technology: "Sequelize",
      tables: own ? [own] : under ? [snake(many)] : [many, snake(many)],
      tableBy: own ? "declared" : "rule",
      ...(schema && { schema }),
      fields,
      relations,
      partial: "id and timestamps are added by the library",
      file,
      line: lineOf(text, at),
    });
  };
  for (const c of calls(
    text,
    /(?:(?:const|let|var|=)\s*(\w+)\s*=\s*)?\w*equelize\w*\.define/,
  )) {
    const name = literal(c.args[0]?.text);
    if (name) add(name, c.at, c.args[1], c.args[2]);
  }
  for (const c of calls(text, /\b([A-Z]\w*)\.init/))
    if (/equelize/.test(text) && c.args.length > 1)
      add(c.name, c.at, c.args[0], c.args[1]);
  for (const c of calls(
    text,
    /\b(\w+)\.(belongsTo|hasMany|hasOne|belongsToMany)/,
  )) {
    const model =
      out.find((m) => m.name === c.name) ??
      (c.name === "this" ? out[0] : undefined);
    const to = /(\w+)$/.exec(c.args[0]?.text ?? "")?.[1];
    if (!model || !to) continue;
    const kind = ASSOCIATION[c.match[2]];
    const o = entriesOf(c.args[1]);
    const key =
      literal(o.get("foreignKey")?.text) ??
      literal(entriesOf(o.get("foreignKey")).get("name")?.text);
    model.relations.push({
      name: literal(o.get("as")?.text) ?? camel(to),
      to,
      kind,
      file,
      line: lineOf(text, c.at),
      ...(kind === "many-to-one" && {
        columns: [key ?? `${camel(to)}Id`],
        columnsBy: key ? ("declared" as const) : ("rule" as const),
      }),
      ...(kind === "many-to-many" &&
        literal(o.get("through")?.text) && {
          through: literal(o.get("through")!.text),
        }),
    });
  }
  return out;
}

// ------------------------------------------------------------------ Python

interface PyClass {
  name: string;
  parents: string[];
  at: number;
  body: string;
  bodyAt: number;
}
function pythonClasses(text: string): PyClass[] {
  const out: PyClass[] = [];
  for (const m of text.matchAll(
    /^([ \t]*)class\s+(\w+)\s*(?:\(([^)]*)\))?\s*:/gm,
  )) {
    const from = m.index! + m[0].length;
    const next = new RegExp(`^[ \\t]{0,${m[1].length}}\\S`, "gm");
    next.lastIndex = text.indexOf("\n", from) + 1 || text.length;
    const end = next.exec(text)?.index ?? text.length;
    if (m[1].length > 0) continue;
    out.push({
      name: m[2],
      parents: (m[3] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      at: m.index!,
      body: text.slice(from, end),
      bodyAt: from,
    });
  }
  return out;
}
/** `name = call(…)` at the level of the class. */
function* pythonFields(c: PyClass) {
  const re = /^([ \t]+)(\w+)\s*(?::\s*([^=\n]+?))?\s*=\s*([\w.]+)\s*\(/gm;
  let level: number | undefined;
  for (let m = re.exec(c.body); m; m = re.exec(c.body)) {
    level ??= m[1].length;
    if (m[1].length !== level) continue;
    const open = re.lastIndex - 1;
    const close = closing(c.body, open, "hash");
    if (close < 0) continue;
    yield {
      name: m[2],
      hint: m[3],
      call: m[4].split(".").at(-1)!,
      args: pieces(c.body, open + 1, close, ",", "hash"),
      at: c.bodyAt + m.index + m[1].length,
    };
    re.lastIndex = close;
  }
}

export function sqlalchemyModels(text: string, file: string): Found[] {
  const out: Found[] = [];
  const columnOf = (name: string, args: Piece[], at: number, hint?: string) => {
    const own = literal(args[0]?.text);
    const all = args.map((a) => a.text).join(", ");
    const type = args
      .slice(own ? 1 : 0)
      .map((a) => /^(?:\w+\.)?([A-Z]\w*)/.exec(a.text)?.[1])
      .find((t) => t && t !== "ForeignKey");
    const key = /primary_key\s*=\s*True/.test(all);
    const nullable = named(args, "nullable");
    const optional = /Optional\[|\|\s*None/.test(hint ?? "");
    const fk = /ForeignKey\(\s*["']([\w.]+)\.(\w+)["']/.exec(all);
    const place = { file, line: lineOf(text, at) };
    const hinted = /Mapped\[\s*(?:Optional\[)?\s*(\w+)/.exec(hint ?? "")?.[1];
    const field: ProjectField = {
      name,
      column: own ?? name,
      columnBy: own ? "declared" : "rule",
      ...((type ?? PY[hinted ?? ""]) && {
        type: (type ?? PY[hinted!]).toLowerCase(),
      }),
      ...(key
        ? { key, nullable: false }
        : isFalse(nullable)
          ? { nullable: false }
          : isTrue(nullable) || optional
            ? { nullable: true }
            : hint
              ? { nullable: false }
              : { nullable: true }),
      ...(/unique\s*=\s*True/.test(all) && { unique: true }),
      ...place,
    };
    const relation: ProjectRelation | undefined = fk
      ? {
          name,
          to: fk[1],
          kind: "many-to-one",
          columns: [own ?? name],
          columnsBy: "declared",
          ...place,
        }
      : undefined;
    return { field, relation };
  };
  for (const c of pythonClasses(text)) {
    const t = /^[ \t]+__tablename__\s*=\s*(["'][^"']+["'])/m.exec(c.body);
    const fields: ProjectField[] = [];
    const relations: ProjectRelation[] = [];
    for (const f of pythonFields(c)) {
      if (f.call === "Column" || f.call === "mapped_column") {
        const r = columnOf(f.name, f.args, f.at, f.hint);
        fields.push(r.field);
        if (r.relation) relations.push(r.relation);
      } else if (f.call === "relationship") {
        const to =
          literal(f.args[0]?.text) ??
          /^(\w+)$/.exec(f.args[0]?.text ?? "")?.[1] ??
          /Mapped\[\s*(?:[Ll]ist\[)?\s*["']?(\w+)/.exec(f.hint ?? "")?.[1];
        const through = literal(named(f.args, "secondary"));
        const many = /[Ll]ist\[/.test(f.hint ?? "");
        if (to)
          relations.push({
            name: f.name,
            to,
            kind: named(f.args, "secondary")
              ? "many-to-many"
              : many
                ? "one-to-many"
                : "one-to-one",
            ...(through && { through }),
            file,
            line: lineOf(text, f.at),
          });
      }
    }
    // relationship() does not say on which side the key is; ForeignKey does
    if (!t && fields.length === 0) continue;
    const flask = c.parents.some((p) => /(^|\.)Model$/.test(p));
    const schema =
      /__table_args__[\s\S]{0,300}?["']schema["']\s*:\s*["']([^"']+)/.exec(
        c.body,
      )?.[1];
    out.push({
      name: c.name,
      technology: "SQLAlchemy",
      // without a name it gives its columns to others, except where the library names it
      tables: t ? [literal(t[1])!] : flask ? [snake(c.name)] : [],
      tableBy: t ? "declared" : "rule",
      ...(schema && { schema }),
      fields,
      relations,
      ...(c.parents[0] && { parent: c.parents[0].split(".").at(-1) }),
      file,
      line: lineOf(text, c.at),
    });
  }
  for (const c of calls(
    text,
    /(\w+)\s*(?::\s*\w+)?\s*=\s*(?:\w+\.)?Table/,
    "hash",
  )) {
    const name = literal(c.args[0]?.text);
    if (!name) continue;
    const fields: ProjectField[] = [];
    const relations: ProjectRelation[] = [];
    for (const a of c.args.slice(1)) {
      const m = /^(?:\w+\.)?Column\(/.exec(a.text);
      if (!m) continue;
      const args = pieces(
        a.text,
        m[0].length,
        closing(a.text, m[0].length - 1, "hash"),
        ",",
        "hash",
      );
      const n = literal(args[0]?.text);
      if (!n) continue;
      const r = columnOf(n, args, a.at);
      fields.push(r.field);
      if (r.relation) relations.push(r.relation);
    }
    if (fields.length > 0)
      out.push({
        name: c.name,
        technology: "SQLAlchemy",
        tables: [name],
        tableBy: "declared",
        fields,
        relations,
        file,
        line: lineOf(text, c.at),
      });
  }
  return out;
}
const PY: Record<string, string> = {
  int: "integer",
  str: "text",
  bool: "boolean",
  float: "double",
  datetime: "timestamp",
  date: "date",
  Decimal: "numeric",
  UUID: "uuid",
  bytes: "bytes",
  dict: "json",
};

export function djangoModels(text: string, file: string): Found[] {
  const parts = file.split("/");
  const at = parts.lastIndexOf("models");
  const app = (at > 0 ? parts[at - 1] : parts.at(-2)) ?? "app";
  const out: Found[] = [];
  for (const c of pythonClasses(text)) {
    if (c.parents.length === 0) continue;
    const meta =
      /^[ \t]+class\s+Meta\b[^:]*:([\s\S]*?)(?=^[ \t]{0,4}\S|$(?![\s\S]))/m.exec(
        c.body,
      )?.[1] ?? "";
    const own = /db_table\s*=\s*["']([^"']+)/
      .exec(meta)?.[1]
      ?.replace(/^"|"$/g, "");
    const fields: ProjectField[] = [];
    const relations: ProjectRelation[] = [];
    for (const f of pythonFields(c)) {
      if (!/(Field|ForeignKey)$/.test(f.call)) continue;
      const place = { file, line: lineOf(text, f.at) };
      const col = literal(named(f.args, "db_column"));
      const nullable = isTrue(named(f.args, "null"));
      if (/^(ForeignKey|OneToOneField|ManyToManyField)$/.test(f.call)) {
        const raw = named(f.args, "to") ?? f.args[0]?.text ?? "";
        const to = (literal(raw) ?? raw).split(".").at(-1)!;
        const many = f.call === "ManyToManyField";
        relations.push({
          name: f.name,
          to: to === "self" ? c.name : to,
          kind: many
            ? "many-to-many"
            : f.call === "ForeignKey"
              ? "many-to-one"
              : "one-to-one",
          ...place,
          ...(!many && {
            columns: [col ?? `${f.name}_id`],
            columnsBy: col ? ("declared" as const) : ("rule" as const),
          }),
        });
        if (!many)
          fields.push({
            name: f.name,
            column: col ?? `${f.name}_id`,
            columnBy: col ? "declared" : "rule",
            nullable,
            ...place,
          });
        continue;
      }
      const key = isTrue(named(f.args, "primary_key"));
      fields.push({
        name: f.name,
        column: col ?? f.name,
        columnBy: col ? "declared" : "rule",
        type: DJANGO[f.call] ?? f.call.replace(/Field$/, "").toLowerCase(),
        nullable,
        ...(key && { key }),
        ...(isTrue(named(f.args, "unique")) && { unique: true }),
        ...place,
      });
    }
    const model = c.parents.some((p) => /(^|\.)Model$|Model$/.test(p));
    if (!model && fields.length === 0) continue;
    if (/abstract\s*=\s*True/.test(meta))
      out.push({
        name: c.name,
        technology: "Django",
        tables: [],
        tableBy: "rule",
        fields,
        relations,
        parent: c.parents[0],
        file,
        line: lineOf(text, c.at),
      });
    else
      out.push({
        name: c.name,
        technology: "Django",
        ...(!model && !own && { maybe: true }),
        tables: [own ?? `${app}_${c.name.toLowerCase()}`],
        tableBy: own ? "declared" : "rule",
        fields: fields.some((f) => f.key)
          ? fields
          : [
              {
                name: "id",
                column: "id",
                columnBy: "rule",
                type: "integer",
                key: true,
                nullable: false,
                file,
                line: lineOf(text, c.at),
              },
              ...fields,
            ],
        relations,
        ...(c.parents[0] && { parent: c.parents[0].split(".").at(-1) }),
        file,
        line: lineOf(text, c.at),
      });
  }
  return out;
}
const DJANGO: Record<string, string> = {
  CharField: "varchar",
  TextField: "text",
  EmailField: "varchar",
  SlugField: "varchar",
  URLField: "varchar",
  IntegerField: "integer",
  PositiveIntegerField: "integer",
  SmallIntegerField: "smallint",
  BigIntegerField: "bigint",
  AutoField: "integer",
  BigAutoField: "bigint",
  DecimalField: "numeric",
  FloatField: "double",
  BooleanField: "boolean",
  DateField: "date",
  DateTimeField: "timestamp",
  UUIDField: "uuid",
  JSONField: "json",
  BinaryField: "bytes",
};

// ------------------------------------------------------------------ C#

export function efModels(
  text: string,
  file: string,
  sets: Map<string, string>,
  fluent: Map<
    string,
    { table?: string; schema?: string; columns: Map<string, string> }
  >,
): Found[] {
  const out: Found[] = [];
  for (const m of text.matchAll(
    /((?:\[[^\]\n]*\]\s*)*)(?:public\s+|internal\s+|sealed\s+|partial\s+)*class\s+(\w+)(?:\s*:\s*([\w<>., ]+))?\s*\{/g,
  )) {
    const attr = /\[Table\(\s*"([^"]+)"(?:[^\]]*Schema\s*=\s*"([^"]+)")?/.exec(
      m[1],
    );
    const by = fluent.get(m[2]);
    if (!attr && !by && !sets.has(m[2])) continue;
    const open = m.index! + m[0].length - 1;
    const close = closing(text, open);
    if (close < 0) continue;
    const body = text.slice(open + 1, close);
    const fields: ProjectField[] = [];
    const relations: ProjectRelation[] = [];
    for (const p of body.matchAll(
      /((?:\[[^\]\n]*\]\s*)*)public\s+(?:virtual\s+|required\s+|override\s+)*([\w.]+(?:<[\w.?]+>)?(?:\[\])?\??)\s+(\w+)\s*\{\s*get/g,
    )) {
      const [whole, attrs, type, name] = p;
      if (/NotMapped/.test(attrs)) continue;
      const place = {
        file,
        line: lineOf(text, open + 1 + p.index! + whole.indexOf("public")),
      };
      const list =
        /^(?:ICollection|List|IList|IEnumerable|HashSet)<([\w.]+)>/.exec(type);
      const plain = type.replace(/\?$/, "");
      if (list || !(plain in CS)) {
        // an enum or a class: which of the two is not known from here
        if (list || sets.has(plain) || fluent.has(plain))
          relations.push({
            name,
            to: (list?.[1] ?? plain).split(".").at(-1)!,
            kind: list ? "one-to-many" : "many-to-one",
            ...place,
            ...(!list && {
              columns: [
                /\[ForeignKey\(\s*"(\w+)"/.exec(attrs)?.[1] ?? `${name}Id`,
              ],
              columnsBy: "rule" as const,
            }),
          });
        else
          fields.push({
            name,
            column:
              by?.columns.get(name) ??
              /\[Column\(\s*"([^"]+)"/.exec(attrs)?.[1] ??
              name,
            columnBy:
              by?.columns.has(name) || /\[Column\(\s*"/.test(attrs)
                ? "declared"
                : "rule",
            ...place,
          });
        continue;
      }
      const own =
        /\[Column\(\s*"([^"]+)"/.exec(attrs)?.[1] ?? by?.columns.get(name);
      const key =
        /\[Key\b/.test(attrs) || name === "Id" || name === `${m[2]}Id`;
      const value = !/^(string|byte\[\])$/.test(plain);
      fields.push({
        name,
        column: own ?? name,
        columnBy: own ? "declared" : "rule",
        type: CS[plain],
        ...(key
          ? { key, nullable: false }
          : type.endsWith("?")
            ? { nullable: true }
            : value || /Required/.test(attrs)
              ? { nullable: false }
              : {}),
        ...place,
      });
    }
    const table = by?.table ?? attr?.[1];
    const schema = by?.schema ?? attr?.[2];
    out.push({
      name: m[2],
      technology: "Entity Framework",
      tables: [table ?? sets.get(m[2]) ?? m[2]],
      tableBy: table ? "declared" : "rule",
      ...(schema && { schema }),
      fields,
      relations,
      file,
      line: lineOf(text, m.index! + m[0].indexOf("class")),
    });
  }
  return out;
}
const CS: Record<string, string> = {
  string: "text",
  int: "integer",
  long: "bigint",
  short: "smallint",
  decimal: "numeric",
  double: "double",
  float: "real",
  bool: "boolean",
  DateTime: "timestamp",
  DateTimeOffset: "timestamp",
  DateOnly: "date",
  TimeSpan: "interval",
  Guid: "uuid",
  "byte[]": "bytes",
};
/** `DbSet<Order> Orders`, and what OnModelCreating says. */
export function efConfiguration(text: string) {
  const sets = new Map<string, string>();
  const fluent = new Map<
    string,
    { table?: string; schema?: string; columns: Map<string, string> }
  >();
  for (const m of text.matchAll(/DbSet<([\w.]+)>\??\s+(\w+)/g))
    sets.set(m[1].split(".").at(-1)!, m[2]);
  const read = (name: string, part: string) => {
    const is = fluent.get(name) ?? { columns: new Map<string, string>() };
    const t = /\.ToTable\(\s*"([^"]+)"(?:\s*,\s*"([^"]+)")?/.exec(part);
    if (t) {
      is.table = t[1];
      if (t[2]) is.schema = t[2];
    }
    for (const c of part.matchAll(
      /\.Property\(\s*\w+\s*=>\s*\w+\.(\w+)\s*\)([^;]*?)\.HasColumnName\(\s*"([^"]+)"/g,
    ))
      is.columns.set(c[1], c[3]);
    if (is.table || is.columns.size > 0) fluent.set(name, is);
  };
  for (const m of text.matchAll(/\.Entity<([\w.]+)>\s*\(/g)) {
    const close = closing(text, m.index! + m[0].length - 1);
    const inside = text.slice(m.index!, close);
    // Entity<X>(e => {…}), or Entity<X>().ToTable("x");
    read(
      m[1].split(".").at(-1)!,
      inside.length > m[0].length + 2
        ? inside
        : text.slice(m.index!, text.indexOf(";", close)),
    );
  }
  for (const m of text.matchAll(/IEntityTypeConfiguration<([\w.]+)>[^{]*\{/g))
    read(
      m[1].split(".").at(-1)!,
      text.slice(m.index!, closing(text, m.index! + m[0].length - 1)),
    );
  return { sets, fluent };
}

// ------------------------------------------------------------------ PHP and Ruby

export function laravelModels(text: string, file: string): Found[] {
  const out: Found[] = [];
  for (const m of text.matchAll(
    /class\s+(\w+)\s+extends\s+(Model|Authenticatable|Pivot)\b[^{]*\{/g,
  )) {
    const open = m.index! + m[0].length - 1;
    const close = closing(text, open);
    if (close < 0) continue;
    const body = text.slice(open, close);
    const own = /\$table\s*=\s*["']([^"']+)/.exec(body)?.[1];
    const relations: ProjectRelation[] = [];
    for (const r of body.matchAll(
      /function\s+(\w+)\s*\([^)]*\)[^{]*\{[^}]*?\$this->(belongsTo|hasMany|hasOne|belongsToMany)\(\s*\\?([\w\\]+)::class([^;]*)/g,
    )) {
      const kind = ASSOCIATION[r[2]];
      const key = /^\s*,\s*["']([^"']+)/.exec(r[4])?.[1];
      const to = r[3].split("\\").at(-1)!;
      relations.push({
        name: r[1],
        to,
        kind,
        file,
        line: lineOf(text, open + r.index!),
        ...(kind === "many-to-one" && {
          columns: [key ?? `${snake(r[1])}_id`],
          columnsBy: key ? ("declared" as const) : ("rule" as const),
        }),
        ...(kind === "many-to-many" && key && { through: key }),
      });
    }
    out.push({
      name: m[1],
      technology: "Laravel",
      tables: [own ?? snake(plural(m[1]))],
      tableBy: own ? "declared" : "rule",
      fields: [],
      relations,
      partial: "Eloquent models do not name their columns",
      file,
      line: lineOf(text, m.index!),
    });
  }
  return out;
}

export function railsModels(text: string, file: string): Found[] {
  const out: Found[] = [];
  for (const m of text.matchAll(
    /^\s*class\s+([\w:]+)\s*<\s*(ApplicationRecord|ActiveRecord::Base)\s*$/gm,
  )) {
    const end = text.indexOf("\nclass ", m.index! + 1);
    const body = text.slice(m.index!, end < 0 ? undefined : end);
    const own = /self\.table_name\s*=\s*["']([^"']+)/.exec(body)?.[1];
    const name = m[1].split("::").at(-1)!;
    const relations: ProjectRelation[] = [];
    for (const r of body.matchAll(
      /^\s*(belongs_to|has_many|has_one|has_and_belongs_to_many)\s+:(\w+)([^\n]*)/gm,
    )) {
      const cls = /class_name:\s*["']([\w:]+)/.exec(r[3])?.[1];
      const key = /foreign_key:\s*[:"'](\w+)/.exec(r[3])?.[1];
      const pascal = (s: string) =>
        s.replace(/(?:^|_)(\w)/g, (_, c: string) => c.toUpperCase());
      const kind =
        r[1] === "belongs_to"
          ? "many-to-one"
          : r[1] === "has_one"
            ? "one-to-one"
            : r[1] === "has_many" && !/through:/.test(r[3])
              ? "one-to-many"
              : "many-to-many";
      relations.push({
        name: r[2],
        to:
          cls?.split("::").at(-1) ??
          pascal(
            kind === "many-to-one" || kind === "one-to-one"
              ? r[2]
              : singular(r[2]),
          ),
        kind,
        file,
        line: lineOf(text, m.index! + r.index! + r[0].search(/\S/)),
        ...(kind === "many-to-one" && {
          columns: [key ?? `${r[2]}_id`],
          columnsBy: key ? ("declared" as const) : ("rule" as const),
        }),
      });
    }
    out.push({
      name,
      technology: "Rails",
      tables: [own ?? snake(plural(name))],
      tableBy: own ? "declared" : "rule",
      fields: [],
      relations,
      partial: "Active Record models do not name their columns",
      file,
      line: lineOf(text, m.index! + m[0].search(/\S/)),
    });
  }
  return out;
}

export type { Found, Technology };
