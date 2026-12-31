import type { ContextItem } from "../..";
import { ToolImpl } from ".";
import { joinText } from "../../database/joins";
import { looker } from "../../database/inspect";
import { Connection, DatabaseManager } from "../../database/manager";
import { appliedMigrations, mapping } from "../../database/project/load";
import { Mapping, TableMapping } from "../../database/project/map";
import {
  driftText,
  LEGEND,
  mapText,
  relationsText,
  schemaStory,
  tableStory,
  unmappedText,
  unusedText,
} from "../../database/project/show";
import { connect, schematicText, selectFor } from "../../database/schematic";
import { shortTable, showTable } from "../../database/sql";
import { limits } from "../../database/store";
import { wordsIn } from "../projectIndex/facts";
import { cut, dialectOf, explained, wrong } from "./database";

const item = (name: string, content: string): ContextItem => ({
  name,
  description: "",
  content,
});
const plain = (s: string) => s.toLowerCase().replace(/[_\s"]/g, "");

/** A table, by its own name or by the one that the project gives it. */
function oneOf(map: Mapping, given: unknown, what = "table"): TableMapping {
  if (typeof given !== "string" || !given.trim())
    throw wrong(`\`${what}\` is missing.`);
  const name = given.trim().replace(/"/g, "");
  const by = [
    (t: TableMapping) =>
      showTable(t.table).toLowerCase() === name.toLowerCase() ||
      shortTable(t.table).toLowerCase() === name.toLowerCase(),
    (t: TableMapping) => t.table.name.toLowerCase() === name.toLowerCase(),
    (t: TableMapping) =>
      t.models.some(
        (m) =>
          m.model.name.toLowerCase() === name.toLowerCase() &&
          !m.model.deprecated,
      ),
    (t: TableMapping) =>
      t.types.some((m) => plain(m.name) === plain(name)) ||
      plain(t.table.name) === plain(name),
  ];
  for (const f of by) {
    const found = map.tables.filter(f);
    if (found.length === 1) return found[0];
    if (found.length > 1)
      throw wrong(
        `${name} can be ${found.map((t) => showTable(t.table)).join(" or ")}. Name one with its schema.`,
      );
  }
  const lost = map.lost.find(
    (l) => l.model.name.toLowerCase() === name.toLowerCase(),
  );
  if (lost)
    throw wrong(
      `${name} is a model (${lost.model.file}:${lost.model.line}), and its table ${lost.model.tables.join(" or ")} is not in the database.`,
    );
  const words = wordsIn(name);
  const near = map.tables
    .filter((t) =>
      [t.table.name, ...t.models.map((m) => m.model.name)].some((n) =>
        wordsIn(n).some((w) => words.includes(w)),
      ),
    )
    .slice(0, 8);
  throw wrong(
    `There is no table or model ${name}.${
      near.length > 0
        ? ` Similar: ${near.map((t) => shortTable(t.table)).join(", ")}.`
        : ` Tables: ${map.tables
            .slice(0, 40)
            .map((t) => shortTable(t.table))
            .join(", ")}.`
    }`,
  );
}

const manager = () => DatabaseManager.getInstance();
/** In its turn, with a record, and to be stopped, as everything that asks the database. */
const looked = async (
  c: Connection,
  label: string,
  toolCallId: string | undefined,
  job: (signal: AbortSignal) => Promise<string>,
) => (await manager().run(c, { sql: label, toolCallId }, job)).result;

export const dbProjectImpl: ToolImpl = (args, extras) =>
  explained(async () => {
    const c = await manager().current(extras.ide, args.connection);
    const what = String(args.what ?? "map");
    const schema = args.schema ? String(args.schema) : undefined;
    const text = await looked(
      c,
      `compare with the project: ${what}${args.table ? ` ${args.table}` : ""}`,
      extras.toolCallId,
      async (signal) => {
        const map = await mapping(extras.ide, c, schema);
        if (map.tables.length === 0)
          return `${c.profile.name} has no tables${schema ? ` in ${schema}` : ""}.`;
        const one = args.table ? oneOf(map, args.table) : undefined;
        const look = looker(c, { timeoutMs: limits().seconds * 1000, signal });
        switch (what) {
          case "table":
            return `${await tableStory(map, one ?? oneOf(map, args.table), extras.ide)}\n${LEGEND}`;
          case "schema":
            return schemaStory(map, c.profile.name, c.server);
          case "relations":
            return relationsText(map, one?.table);
          case "drift":
            return driftText(
              map,
              await appliedMigrations(c, map, signal),
              one?.table,
            );
          case "unmapped":
            return unmappedText(map);
          case "unused":
            return unusedText(c, map, look);
          default:
            return mapText(map, one);
        }
      },
    );
    return [
      item(
        `${c.profile.name}: ${what}${args.table ? ` ${args.table}` : ""}`,
        cut(`${dialectOf(c)}. ${text}`, extras),
      ),
    ];
  });

const listOf = (given: unknown): string[] =>
  (Array.isArray(given)
    ? given
    : typeof given === "string"
      ? given.split(",")
      : []
  )
    .map((s) => String(s).trim())
    .filter(Boolean);

export const dbSchematicImpl: ToolImpl = (args, extras) =>
  explained(async () => {
    const c = await manager().current(extras.ide, args.connection);
    const task = typeof args.task === "string" ? args.task.trim() : "";
    const names = listOf(args.tables);
    const text = await looked(
      c,
      `schematic${names.length > 0 ? ` of ${names.join(", ")}` : ""}`,
      extras.toolCallId,
      async () => {
        const map = await mapping(
          extras.ide,
          c,
          args.schema ? String(args.schema) : undefined,
        );
        if (args.from || args.to)
          return `${dialectOf(c)}. ${joinText(map, oneOf(map, args.from, "from").table, oneOf(map, args.to, "to").table)}`;
        const words = wordsIn(task);
        const all = map.tables.map((t) => shortTable(t.table));
        let chosen: TableMapping[];
        const notes: string[] = [];
        if (names.length > 0)
          chosen = [...new Set(names.map((n) => oneOf(map, n)))];
        else if (task) {
          const s = await selectFor(map, task, extras.ide);
          chosen = s.chosen.map((x) => x.t);
          if (chosen.length === 0)
            return `${dialectOf(c)}. No table of ${c.profile.name} fits this by its name, its columns or the project. Tables: ${all.slice(0, 80).join(", ")}${all.length > 80 ? " …" : ""}. Call again with tables=[…].`;
          notes.push(
            ...s.chosen.map(
              (x) => `${shortTable(x.t.table)}: ${x.why.join("; ")}`,
            ),
          );
          if (s.sources.length > 0)
            notes.push(
              `The project's own use of these words: ${s.sources.join("; ")}`,
            );
          if (s.unknown.length > 0)
            notes.push(
              `Not found anywhere: ${s.unknown.join(", ")}. Ask the user what is meant if it matters.`,
            );
        } else if (map.tables.length <= 8) chosen = map.tables;
        else
          throw wrong(
            `Say what it is for: task="the question", or tables=[…]. ${c.profile.name} has ${all.length} tables: ${all.slice(0, 80).join(", ")}${all.length > 80 ? " …" : ""}`,
          );
        const { paths, between, alone } = connect(map, chosen);
        const rest = all.length - chosen.length - between.length;
        return [
          schematicText({
            name: c.profile.name,
            server: c.server,
            map,
            tables: chosen,
            between,
            paths,
            alone,
            words,
          }),
          ...(notes.length > 0
            ? ["", "WHY THESE", ...notes.map((n) => `  ${n}`)]
            : []),
          ...(rest > 0
            ? [
                `  ${rest} other tables were left out${names.length === 0 ? "; tables=[…] shows the ones you name" : ""}.`,
              ]
            : []),
        ].join("\n");
      },
    );
    return [item(`${c.profile.name}: schematic`, cut(text, extras))];
  });
