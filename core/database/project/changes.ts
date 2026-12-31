/**
 * What migrations and SQL files do to a schema, step by step, and the schema they leave together.
 * Read from the text; what is put together while a migration runs cannot be seen here.
 */
import {
  calls,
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
} from "./text";
import type { ColumnSpec, ExpectedTable, SchemaChange } from "./types";

const NAME = String.raw`(?:"[^"]+"|\`[^\`]+\`|\[[^\]]+\]|[\w$]+)`;
const TABLE = String.raw`(?:(${NAME})\s*\.\s*)?(${NAME})`;
const bare = (s: string | undefined) =>
  s?.replace(/^["\`[]|["\`\]]$/g, "") ?? "";

const NO_COLUMN =
  /^(?:constraint|primary\s+key|foreign\s+key|unique|check|exclude|key|index|like|fulltext|spatial|period)\b/i;
const TYPE_END =
  /\s+(?:not\s+null|null|default|primary|unique|references|check|constraint|collate|generated|auto_increment|autoincrement|comment|on\s+update)\b/i;

export function columnSpec(text: string): ColumnSpec | undefined {
  const m = new RegExp(`^(${NAME})\\s*([\\s\\S]*)$`).exec(text.trim());
  if (!m || (NO_COLUMN.test(text.trim()) && !/^["\`[]/.test(text.trim())))
    return undefined;
  const rest = ` ${m[2]}`;
  const end = TYPE_END.exec(rest);
  const type = rest
    .slice(0, end ? end.index : undefined)
    .replace(/\s+/g, " ")
    .trim();
  const ref = new RegExp(
    `\\breferences\\s+${TABLE}\\s*(?:\\(\\s*(${NAME})\\s*\\))?`,
    "i",
  ).exec(rest);
  const key = /\bprimary\s+key\b/i.test(rest);
  return {
    name: bare(m[1]),
    ...(type && { type: type.toLowerCase() }),
    nullable:
      !key &&
      !/\bnot\s+null\b/i.test(rest) &&
      !/^(big|small)?serial/i.test(type),
    ...(key && { key }),
    ...(/\bunique\b/i.test(rest) && { unique: true }),
    ...(ref && {
      references: {
        table: bare(ref[2]),
        ...(ref[3] && { column: bare(ref[3]) }),
      },
    }),
  };
}

const list = (s: string) =>
  s
    .split(",")
    .map((x) => bare(x.trim()))
    .filter(Boolean);

/** `at`: where the SQL stands in its file. */
export function sqlChanges(
  sql: string,
  where: (at: number) => { file: string; line: number },
): SchemaChange[] {
  const out: SchemaChange[] = [];
  for (const s of pieces(sql, 0, sql.length, ";", "dash")) {
    const t = s.text;
    const place = where(s.at);
    let m = new RegExp(
      `^create\\s+(?:(?:global|local|temp|temporary|unlogged)\\s+)*table\\s+(?:if\\s+not\\s+exists\\s+)?${TABLE}\\s*\\(`,
      "i",
    ).exec(t);
    if (m) {
      if (/\btemp(orary)?\b/i.test(t.slice(0, m[0].length))) continue;
      const open = m[0].length - 1;
      const close = closing(t, open, "dash");
      const table = bare(m[2]);
      const schema = m[1] && { schema: bare(m[1]) };
      const parts = pieces(
        t,
        open + 1,
        close < 0 ? t.length : close,
        ",",
        "dash",
      );
      const columns = parts.flatMap((p) => {
        const c = columnSpec(p.text);
        return c ? { ...c, line: where(s.at + p.at).line } : [];
      });
      for (const p of parts) {
        const pk = /primary\s+key\s*\(([^)]*)\)/i.exec(
          NO_COLUMN.test(p.text) ? p.text : "",
        );
        if (pk)
          for (const n of list(pk[1]))
            Object.assign(columns.find((c) => c.name === n) ?? {}, {
              key: true,
              nullable: false,
            });
        const uq =
          /^(?:constraint\s+\S+\s+)?unique\s*(?:key\s+\S+\s*)?\(([^)]*)\)/i.exec(
            p.text,
          );
        if (uq && !uq[1].includes(","))
          Object.assign(
            columns.find((c) => c.name === bare(uq[1].trim())) ?? {},
            { unique: true },
          );
      }
      out.push({ op: "create", table, ...schema, columns, ...place });
      for (const p of parts) {
        const fk = reference(p.text);
        if (fk)
          out.push({
            op: "reference",
            table,
            ...schema,
            ...fk,
            ...where(s.at + p.at),
          });
      }
      continue;
    }
    m = new RegExp(`^drop\\s+table\\s+(?:if\\s+exists\\s+)?${TABLE}`, "i").exec(
      t,
    );
    if (m) {
      out.push({
        op: "drop",
        table: bare(m[2]),
        ...(m[1] && { schema: bare(m[1]) }),
        ...place,
      });
      continue;
    }
    m = new RegExp(
      `^alter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?${TABLE}\\s+`,
      "i",
    ).exec(t);
    if (!m) continue;
    const on = {
      table: bare(m[2]),
      ...(m[1] && { schema: bare(m[1]) }),
      ...place,
    };
    for (const p of pieces(t, m[0].length, t.length, ",", "dash")) {
      const fk = /^add\b/i.test(p.text)
        ? reference(p.text.replace(/^add\s+/i, ""))
        : undefined;
      const add = /^add\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?/i.exec(
        p.text,
      );
      const ren = new RegExp(
        `^rename\\s+(?:column\\s+)?(${NAME})\\s+to\\s+(${NAME})`,
        "i",
      ).exec(p.text);
      const to = new RegExp(`^rename\\s+to\\s+(${NAME})`, "i").exec(p.text);
      const drop = new RegExp(
        `^drop\\s+(?:column\\s+)?(?:if\\s+exists\\s+)?(${NAME})`,
        "i",
      ).exec(p.text);
      if (fk) out.push({ op: "reference", ...on, ...fk });
      else if (to) out.push({ op: "rename", ...on, to: bare(to[1]) });
      else if (ren)
        out.push({
          op: "renameColumn",
          ...on,
          column: bare(ren[1]),
          to: bare(ren[2]),
        });
      else if (add) {
        const c = columnSpec(p.text.slice(add[0].length));
        if (c) out.push({ op: "add", ...on, columns: [c] });
      } else if (
        drop &&
        !/^drop\s+(constraint|index|primary|foreign|default|not)\b/i.test(
          p.text,
        )
      )
        out.push({ op: "dropColumn", ...on, column: bare(drop[1]) });
    }
  }
  return out;
}

function reference(t: string) {
  const m = new RegExp(
    `^(?:constraint\\s+${NAME}\\s+)?foreign\\s+key\\s*(?:${NAME}\\s*)?\\(([^)]*)\\)\\s*references\\s+${TABLE}\\s*(?:\\(([^)]*)\\))?`,
    "i",
  ).exec(t);
  return (
    m && { columns: list(m[1]), to: bare(m[3]), references: list(m[4] ?? "") }
  );
}

/** Of a file with both directions only the way up. */
export function upOnly(text: string, file: string): string {
  const keep = (from: number, to: number) =>
    text.slice(0, from).replace(/[^\n]/g, " ") + text.slice(from, to);
  if (file.endsWith(".sql")) {
    const down =
      /^--\s*(?:\+goose\s+Down|migrate:down|\+migrate\s+Down|@?UNDO|rollback)\b/im.exec(
        text,
      );
    return down ? text.slice(0, down.index) : text;
  }
  if (file.endsWith(".py")) {
    const up = /^def\s+upgrade\b/m.exec(text);
    const down = /^def\s+downgrade\b/m.exec(text);
    return up
      ? keep(up.index, down && down.index > up.index ? down.index : text.length)
      : text;
  }
  if (file.endsWith(".rb")) {
    const up = /^\s*def\s+(?:up|change)\b/m.exec(text);
    const down = /^\s*def\s+down\b/m.exec(text);
    return up
      ? keep(up.index, down && down.index > up.index ? down.index : text.length)
      : text;
  }
  const up =
    /(?:\bup\s*(?::\s*(?:async\s*)?(?:function\s*)?)?\(|exports\.up\s*=|function\s+up\s*\(|const\s+up\s*=)/.exec(
      text,
    );
  const down =
    /(?:\basync\s+down\s*\(|\bdown\s*(?::\s*(?:async\s*)?(?:function\s*)?)?\(|exports\.down\s*=|function\s+down\s*\(|const\s+down\s*=)/.exec(
      text,
    );
  if (!up) return text;
  return keep(
    up.index,
    down && down.index > up.index ? down.index : text.length,
  );
}

/** SQL and calls of the migration libraries, in the order in which they stand in the file. */
export function codeChanges(text: string, file: string): SchemaChange[] {
  const at: { at: number; c: SchemaChange }[] = [];
  const place = (i: number) => ({ file, line: lineOf(text, i) });
  const add = (i: number, c: SchemaChange) => at.push({ at: i, c });
  const py = file.endsWith(".py");
  const style = py || file.endsWith(".rb") ? "hash" : "slash";

  // SQL as a text: queryRunner.query(`…`), op.execute("…"), knex.raw(…), DB::statement(…), execute <<-SQL
  for (const c of calls(
    text,
    /\b(query|raw|execute|statement|executeSql|sql)/,
    style,
  )) {
    const s =
      literal(c.args[0]?.text) ??
      /^(?:text|sa\.text)\((["'`]{1,3})([\s\S]*)\1\)$/.exec(
        c.args[0]?.text ?? "",
      )?.[2] ??
      /^"""([\s\S]*)"""$/.exec(c.args[0]?.text ?? "")?.[1];
    if (s) for (const x of sqlChanges(s, () => place(c.at))) add(c.at, x);
  }

  const spec = (
    p: Piece | undefined,
    name?: string,
  ): ColumnSpec | undefined => {
    const o = entriesOf(p);
    const n = name ?? literal(o.get("name")?.text);
    if (!n) return undefined;
    const type =
      literal(o.get("type")?.text) ??
      /(?:DataTypes?|Sequelize)\.(\w+)/.exec(
        o.get("type")?.text ?? p?.text ?? "",
      )?.[1];
    const key =
      isTrue(o.get("isPrimary")?.text) || isTrue(o.get("primaryKey")?.text);
    const nullable = o.get("isNullable")?.text ?? o.get("allowNull")?.text;
    const ref = entriesOf(o.get("references"));
    const to =
      literal(ref.get("model")?.text) ??
      literal(entriesOf(ref.get("model")).get("tableName")?.text);
    return {
      name: n,
      ...(type && { type: type.toLowerCase() }),
      ...(key
        ? { key, nullable: false }
        : isTrue(nullable)
          ? { nullable: true }
          : isFalse(nullable)
            ? { nullable: false }
            : {}),
      ...((isTrue(o.get("isUnique")?.text) ||
        isTrue(o.get("unique")?.text)) && { unique: true }),
      ...(to && {
        references: {
          table: to,
          ...(literal(ref.get("key")?.text) && {
            column: literal(ref.get("key")!.text),
          }),
        },
      }),
    };
  };
  const inner = (p: Piece | undefined) => {
    const m = /^new\s+\w+\s*\(/.exec(p?.text ?? "");
    return m
      ? {
          text: p!.text.slice(m[0].length, closing(p!.text, m[0].length - 1)),
          at: p!.at + m[0].length,
        }
      : p;
  };
  const some = (p: Piece | undefined): Piece[] =>
    p?.text.startsWith("[")
      ? pieces(p.text.slice(1, -1)).map((x) => ({ ...x, at: p.at + 1 + x.at }))
      : p
        ? [p]
        : [];

  if (!py && !file.endsWith(".rb") && !file.endsWith(".php")) {
    // TypeORM and Sequelize call them the same, with other arguments
    for (const c of calls(
      text,
      /\.(createTable|dropTable|addColumns?|dropColumns?|removeColumn|renameColumn|renameTable|createForeignKeys?)/,
    )) {
      const table = literal(c.args[0]?.text);
      const on = { table: table ?? "", ...place(c.at) };
      if (c.name === "createTable") {
        const o = entriesOf(inner(c.args[0]));
        const own = table ?? literal(o.get("name")?.text);
        if (!own) continue;
        if (
          table &&
          /^(?:async\s*)?(?:\(?\s*\w+[^)]*\)?\s*=>|function)/.test(
            c.args[1]?.text ?? "",
          )
        ) {
          builder(c.args[1], own, "create", add, place);
          continue;
        }
        const columns = table
          ? [...entriesOf(c.args[1])].flatMap(([k, v]) => spec(v, k) ?? [])
          : some(o.get("columns")).flatMap((p) => spec(inner(p)) ?? []);
        add(c.at, { op: "create", ...on, table: own, columns });
        for (const f of some(o.get("foreignKeys"))) {
          const k = entriesOf(inner(f));
          const to = literal(k.get("referencedTableName")?.text);
          if (to)
            add(c.at, {
              op: "reference",
              ...on,
              table: own,
              columns: names(k.get("columnNames")),
              to,
              references: names(k.get("referencedColumnNames")),
            });
        }
      } else if (!table) continue;
      else if (c.name === "dropTable") add(c.at, { op: "drop", ...on });
      else if (c.name === "renameTable" && literal(c.args[1]?.text))
        add(c.at, { op: "rename", ...on, to: literal(c.args[1].text)! });
      else if (/^addColumns?$/.test(c.name)) {
        const byName = literal(c.args[1]?.text);
        const columns = byName
          ? [spec(c.args[2], byName)]
          : some(c.args[1]).map((p) => spec(inner(p)));
        add(c.at, {
          op: "add",
          ...on,
          columns: columns.filter((x): x is ColumnSpec => !!x),
        });
      } else if (/^(dropColumns?|removeColumn)$/.test(c.name)) {
        for (const p of some(c.args[1]))
          if (literal(p.text))
            add(c.at, { op: "dropColumn", ...on, column: literal(p.text)! });
      } else if (c.name === "renameColumn") {
        const [a, b] = [literal(c.args[1]?.text), literal(c.args[2]?.text)];
        if (a && b) add(c.at, { op: "renameColumn", ...on, column: a, to: b });
      } else
        for (const f of some(c.args[1])) {
          const k = entriesOf(inner(f));
          const to = literal(k.get("referencedTableName")?.text);
          if (to)
            add(c.at, {
              op: "reference",
              ...on,
              columns: names(k.get("columnNames")),
              to,
              references: names(k.get("referencedColumnNames")),
            });
        }
    }
    // knex.schema.alterTable("x", (t) => { … })
    for (const c of calls(text, /\.(alterTable|table)/)) {
      const table = literal(c.args[0]?.text);
      if (table && c.args[1]) builder(c.args[1], table, "alter", add, place);
    }
  }
  if (file.endsWith(".php"))
    for (const c of calls(
      text,
      /Schema::(create|table|drop|dropIfExists|rename)/,
    )) {
      const table = literal(c.args[0]?.text);
      if (!table) continue;
      if (c.name === "create" || c.name === "table")
        builder(
          c.args[1],
          table,
          c.name === "create" ? "create" : "alter",
          add,
          place,
        );
      else if (c.name === "rename")
        add(c.at, {
          op: "rename",
          table,
          to: literal(c.args[1]?.text) ?? table,
          ...place(c.at),
        });
      else add(c.at, { op: "drop", table, ...place(c.at) });
    }
  if (py)
    for (const c of calls(
      text,
      /\bop\.(create_table|drop_table|add_column|drop_column|alter_column|rename_table|create_foreign_key)/,
      "hash",
    )) {
      const table = literal(c.args[0]?.text);
      if (!table) continue;
      const on = { table, ...place(c.at) };
      const col = (p: Piece): ColumnSpec | undefined => {
        const m = /^(?:\w+\.)?Column\(/.exec(p.text);
        if (!m) return undefined;
        const a = pieces(
          p.text,
          m[0].length,
          closing(p.text, m[0].length - 1, "hash"),
          ",",
          "hash",
        );
        const n = literal(a[0]?.text);
        const type = /^(?:[\w.]+\.)?([A-Z]\w*)/.exec(a[1]?.text ?? "")?.[1];
        const fk = /ForeignKey\(\s*["'](?:\w+\.)?(\w+)\.(\w+)["']/.exec(p.text);
        return n
          ? {
              name: n,
              ...(type &&
                type !== "ForeignKey" && { type: type.toLowerCase() }),
              nullable:
                !isFalse(named(a, "nullable")) &&
                !isTrue(named(a, "primary_key")),
              ...(isTrue(named(a, "primary_key")) && { key: true }),
              ...(fk && { references: { table: fk[1], column: fk[2] } }),
            }
          : undefined;
      };
      if (c.name === "create_table") {
        const columns = c.args.flatMap((a) => col(a) ?? []);
        for (const a of c.args) {
          const pk = /PrimaryKeyConstraint\(([^)]*)\)/.exec(a.text);
          if (pk)
            for (const n of names({ text: `[${pk[1]}]`, at: 0 }))
              Object.assign(columns.find((x) => x.name === n) ?? {}, {
                key: true,
                nullable: false,
              });
        }
        add(c.at, { op: "create", ...on, columns });
        for (const a of c.args) {
          const fk =
            /ForeignKeyConstraint\(\s*(\[[^\]]*\])\s*,\s*(\[[^\]]*\])/.exec(
              a.text,
            );
          const to =
            fk && names({ text: fk[2], at: 0 }).map((x) => x.split("."));
          if (fk && to)
            add(c.at, {
              op: "reference",
              ...on,
              columns: names({ text: fk[1], at: 0 }),
              to: to[0].at(-2)!,
              references: to.map((x) => x.at(-1)!),
            });
        }
      } else if (c.name === "drop_table") add(c.at, { op: "drop", ...on });
      else if (c.name === "rename_table")
        add(c.at, {
          op: "rename",
          ...on,
          to: literal(c.args[1]?.text) ?? table,
        });
      else if (c.name === "add_column" && col(c.args[1] ?? { text: "", at: 0 }))
        add(c.at, { op: "add", ...on, columns: [col(c.args[1])!] });
      else if (c.name === "drop_column" && literal(c.args[1]?.text))
        add(c.at, {
          op: "dropColumn",
          ...on,
          column: literal(c.args[1].text)!,
        });
      else if (
        c.name === "alter_column" &&
        literal(named(c.args, "new_column_name"))
      )
        add(c.at, {
          op: "renameColumn",
          ...on,
          column: literal(c.args[1]?.text) ?? "",
          to: literal(named(c.args, "new_column_name"))!,
        });
    }
  if (file.endsWith(".rb"))
    for (const c of rubyChanges(text, place)) add(c.at, c.c);
  return at.sort((a, b) => a.at - b.at).map((x) => x.c);
}

const names = (p: Piece | undefined) =>
  literal(p?.text) !== undefined
    ? [literal(p!.text)!]
    : pieces((p?.text ?? "").replace(/^\[|\]$/g, "")).flatMap(
        (x) => literal(x.text) ?? [],
      );

type Add = (at: number, c: SchemaChange) => void;

/** `t.string("name").notNullable()` of Knex, `$table->string('name')->nullable()` of Laravel. */
function builder(
  p: Piece | undefined,
  table: string,
  how: "create" | "alter",
  add: Add,
  place: (i: number) => { file: string; line: number },
) {
  if (!p) return;
  const columns: ColumnSpec[] = [];
  const later: SchemaChange[] = [];
  const whole = { table, ...place(p.at) };
  const re = /(?:\$?\w+)(?:\.|->)(\w+)\s*\(/g;
  for (const { text: line, at } of statementsOf(p)) {
    const on = { table, ...place(at) };
    re.lastIndex = 0;
    const m = re.exec(line);
    if (!m) continue;
    const close = closing(line, re.lastIndex - 1);
    const args = pieces(line, re.lastIndex, close);
    const rest = line.slice(close + 1);
    const n = literal(args[0]?.text);
    const nullable = /nullable\(\s*\)/.test(rest);
    switch (m[1]) {
      case "id":
      case "increments":
      case "bigIncrements":
        columns.push({
          line: on.line,
          name: n ?? "id",
          type: "bigint",
          key: true,
          nullable: false,
        });
        break;
      case "timestamps":
        columns.push(
          { name: "created_at", type: "timestamp", nullable: true },
          { name: "updated_at", type: "timestamp", nullable: true },
        );
        break;
      case "softDeletes":
        columns.push({
          line: on.line,
          name: "deleted_at",
          type: "timestamp",
          nullable: true,
        });
        break;
      case "rememberToken":
        columns.push({
          line: on.line,
          name: "remember_token",
          type: "varchar",
          nullable: true,
        });
        break;
      case "dropColumn":
      case "dropColumns":
        for (const a of args)
          for (const c of names(a))
            later.push({ op: "dropColumn", ...on, column: c });
        break;
      case "renameColumn":
        if (n && literal(args[1]?.text))
          later.push({
            op: "renameColumn",
            ...on,
            column: n,
            to: literal(args[1].text)!,
          });
        break;
      case "foreign": {
        const to =
          /(?:->|\.)(?:on|inTable)\(\s*["']([^"']+)/.exec(rest)?.[1] ??
          /references\(\s*["'](\w+)\.\w+/.exec(rest)?.[1];
        if (to)
          later.push({
            op: "reference",
            ...on,
            columns: names(args[0]),
            to,
            references: [
              /references\(\s*["'](?:\w+\.)?(\w+)/.exec(rest)?.[1] ?? "id",
            ],
          });
        break;
      }
      case "primary":
      case "unique":
      case "index":
      case "dropForeign":
      case "dropIndex":
      case "dropUnique":
      case "dropPrimary":
      case "engine":
      case "charset":
      case "comment":
        break;
      default:
        if (!n) break;
        {
          const con = /constrained\(\s*(?:["']([^"']+)["'])?/.exec(rest);
          const knex =
            /\.references\(\s*["'](?:(\w+)\.)?(\w+)["']\s*\)(?:\.(?:inTable|on)\(\s*["'](\w+))?/.exec(
              rest,
            );
          const to = con
            ? (con[1] ?? plural(n.replace(/_id$/, "")))
            : (knex?.[3] ?? knex?.[1]);
          columns.push({
            line: on.line,
            name: n,
            type: /^foreign/.test(m[1]) ? "bigint" : m[1].toLowerCase(),
            nullable: on.file.endsWith(".php")
              ? nullable
              : !/notNullable\(/.test(rest) && !/primary\(/.test(rest),
            ...(/(?:->|\.)primary\(/.test(rest) && { key: true }),
            ...(/(?:->|\.)unique\(/.test(rest) && { unique: true }),
            ...(to && { references: { table: to, column: knex?.[2] ?? "id" } }),
          });
        }
    }
  }
  if (how === "create") add(p.at, { op: "create", ...whole, columns });
  else if (columns.length > 0) add(p.at, { op: "add", ...whole, columns });
  later.forEach((c) => add(p.at, c));
}

/** The statements inside of a function that is passed on. */
function statementsOf(p: Piece): Piece[] {
  const open = p.text.indexOf("{");
  const from = open < 0 ? p.text.indexOf("=>") + 2 : open + 1;
  const to = open < 0 ? p.text.length : closing(p.text, open);
  // without semicolons a statement ends where a line begins with the next one
  return pieces(p.text, from, to < 0 ? p.text.length : to, ";").flatMap((s) => {
    let at = p.at + s.at;
    return s.text.split(/\n(?=\s*\$?\w+(?:\.|->)\w+\s*\()/).map((text) => {
      const lead = text.length - text.trimStart().length;
      const one = { text: text.trim(), at: at + lead };
      at += text.length + 1;
      return one;
    });
  });
}

function rubyChanges(
  text: string,
  place: (i: number) => { file: string; line: number },
) {
  const out: { at: number; c: SchemaChange }[] = [];
  for (const m of text.matchAll(
    /^([ \t]*)create_table\s+[:"'](\w+)["']?([^\n]*?)\bdo\s*\|(\w+)\|([\s\S]*?)^\1end\b/gm,
  )) {
    const columns: ColumnSpec[] = /id:\s*false/.test(m[3])
      ? []
      : [{ name: "id", type: "bigint", key: true, nullable: false }];
    const refs: SchemaChange[] = [];
    const on = { table: m[2], ...place(m.index! + m[1].length) };
    for (const l of m[5].matchAll(
      new RegExp(
        `^\\s*${m[4]}\\.(\\w+)(?:\\s+[:"'](\\w+)["']?)?([^\\n]*)`,
        "gm",
      ),
    )) {
      const [, type, name, rest] = l;
      const nullable = !/null:\s*false/.test(rest);
      if (type === "timestamps")
        columns.push(
          { name: "created_at", type: "timestamp", nullable: false },
          { name: "updated_at", type: "timestamp", nullable: false },
        );
      else if (type === "index" || !name) continue;
      else if (type === "references" || type === "belongs_to") {
        const to = /to_table:\s*[:"'](\w+)/.exec(rest)?.[1] ?? plural(name);
        columns.push({
          name: `${name}_id`,
          type: "bigint",
          nullable,
          ...(/foreign_key/.test(rest) && {
            references: { table: to, column: "id" },
          }),
        });
      } else columns.push({ name, type, nullable });
    }
    out.push(
      { at: m.index!, c: { op: "create", ...on, columns } },
      ...refs.map((c) => ({ at: m.index!, c })),
    );
  }
  for (const m of text.matchAll(
    /^[ \t]*(add_column|remove_column|rename_column|drop_table|rename_table|add_foreign_key|add_reference)\s+([^\n]*)/gm,
  )) {
    const a = m[2].split(",").map((s) => /^\s*[:"']?(\w+)/.exec(s)?.[1] ?? "");
    const at = m.index!;
    const on = { table: a[0], ...place(at + m[0].search(/\S/)) };
    if (m[1] === "add_column")
      out.push({
        at,
        c: {
          op: "add",
          ...on,
          columns: [
            { name: a[1], type: a[2], nullable: !/null:\s*false/.test(m[2]) },
          ],
        },
      });
    if (m[1] === "add_reference")
      out.push({
        at,
        c: {
          op: "add",
          ...on,
          columns: [
            {
              name: `${a[1]}_id`,
              type: "bigint",
              nullable: !/null:\s*false/.test(m[2]),
              ...(/foreign_key/.test(m[2]) && {
                references: { table: plural(a[1]), column: "id" },
              }),
            },
          ],
        },
      });
    if (m[1] === "remove_column")
      out.push({ at, c: { op: "dropColumn", ...on, column: a[1] } });
    if (m[1] === "rename_column")
      out.push({
        at,
        c: { op: "renameColumn", ...on, column: a[1], to: a[2] },
      });
    if (m[1] === "drop_table") out.push({ at, c: { op: "drop", ...on } });
    if (m[1] === "rename_table")
      out.push({ at, c: { op: "rename", ...on, to: a[1] } });
    if (m[1] === "add_foreign_key") {
      const own =
        /column:\s*[:"'](\w+)/.exec(m[2])?.[1] ??
        `${a[1].replace(/s$/, "")}_id`;
      out.push({
        at,
        c: {
          op: "reference",
          ...on,
          columns: [own],
          to: a[1],
          references: ["id"],
        },
      });
    }
  }
  return out;
}

/** All steps one after the other. */
export function fold(changes: SchemaChange[]): ExpectedTable[] {
  const tables = new Map<string, ExpectedTable>();
  const key = (n: string) => n.toLowerCase();
  for (const c of changes) {
    const place = { file: c.file, line: c.line };
    const t = tables.get(key(c.table));
    const put = (x: ExpectedTable, cols: ColumnSpec[]) => {
      for (const s of cols) {
        x.columns = x.columns.filter((y) => key(y.name) !== key(s.name));
        const here = { file: c.file, line: s.line ?? c.line };
        x.columns.push({ ...s, ...here });
        if (s.references)
          x.references.push({
            columns: [s.name],
            to: s.references.table,
            references: [s.references.column ?? "id"],
            ...here,
          });
      }
    };
    switch (c.op) {
      case "create": {
        // CREATE TABLE IF NOT EXISTS of one that is there
        if (t) break;
        const x: ExpectedTable = {
          name: c.table,
          ...(c.schema && { schema: c.schema }),
          columns: [],
          references: [],
          ...place,
        };
        put(x, c.columns);
        tables.set(key(c.table), x);
        break;
      }
      case "drop":
        tables.delete(key(c.table));
        break;
      case "rename":
        if (t) {
          tables.delete(key(c.table));
          tables.set(key(c.to), { ...t, name: c.to });
        }
        break;
      case "add":
        if (t) put(t, c.columns);
        break;
      case "dropColumn":
        if (t) {
          t.columns = t.columns.filter((y) => key(y.name) !== key(c.column));
          t.references = t.references.filter(
            (r) => !r.columns.some((y) => key(y) === key(c.column)),
          );
        }
        break;
      case "renameColumn":
        if (t) {
          t.columns = t.columns.map((y) =>
            key(y.name) === key(c.column) ? { ...y, name: c.to, ...place } : y,
          );
          t.references = t.references.map((r) => ({
            ...r,
            columns: r.columns.map((y) =>
              key(y) === key(c.column) ? c.to : y,
            ),
          }));
        }
        break;
      case "reference":
        t?.references.push({
          columns: c.columns,
          to: c.to,
          references: c.references,
          ...place,
        });
    }
  }
  return [...tables.values()];
}

const SQL_START =
  /^\s*(?:--[^\n]*\n\s*)*(select|insert|update|delete|with|merge)\b/i;
/** Tables that SQL in a piece of text works with. */
export function tablesIn(sql: string): { table: string; verb: string }[] {
  const start = SQL_START.exec(sql);
  if (!start) return [];
  const out = new Map<string, string>();
  const own = new Set(
    [
      ...sql.matchAll(
        /(?:\bwith|,)\s+(?:recursive\s+)?([\w"]+)\s+as\s*(?:not\s+)?(?:materialized\s*)?\(/gi,
      ),
    ].map((m) => bare(m[1]).toLowerCase()),
  );
  for (const m of sql.matchAll(
    new RegExp(
      `\\b(from|join|into|update|delete\\s+from)\\s+(?:only\\s+)?${TABLE}(?![\\w$"])`,
      "gi",
    ),
  )) {
    const t = bare(m[3]);
    if (
      own.has(t.toLowerCase()) ||
      /^(select|set|lateral|unnest|values)$/i.test(t)
    )
      continue;
    // a function, as in FROM generate_series(…)
    if (!/into/i.test(m[1]) && /^\s*\(/.test(sql.slice(m.index! + m[0].length)))
      continue;
    const verb = /into/i.test(m[1])
      ? "INSERT"
      : /update/i.test(m[1])
        ? "UPDATE"
        : /delete/i.test(m[1]) ||
            (/from/i.test(m[1]) && /^delete/i.test(start[1]))
          ? "DELETE"
          : "SELECT";
    if (!out.has(t)) out.set(t, verb);
  }
  return [...out].map(([table, verb]) => ({ table, verb }));
}
