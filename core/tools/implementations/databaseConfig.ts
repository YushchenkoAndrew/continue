import type { ContextItem, IDE } from "../..";
import { ToolImpl } from ".";
import type { FoundConfig } from "../../database/config/types";
import {
  choose,
  findConfigs,
  tokenOf,
  useConfig,
} from "../../database/config/use";
import type { PlanDraft } from "../approval/registry";
import { BuiltInToolNames } from "../builtIn";
import { connected, cut, explained } from "./database";

const item = (name: string, content: string): ContextItem => ({
  name,
  description: "",
  content,
});

export const kindName = (c: FoundConfig) =>
  c.kind === "postgres"
    ? "PostgreSQL"
    : c.kind === "sqlite"
      ? "SQLite"
      : (c.other ?? "kind of database not known");
const SSL = {
  off: "disabled",
  require: "on, any certificate",
  verify: "on, certificate checked",
};

/** For the model: which values there are, and of those that let somebody in only that they are there. */
function describe(c: FoundConfig): string {
  const place = [
    kindName(c),
    ...(c.kind === "postgres"
      ? [
          c.host ? `host ${c.host}:${c.port}` : "host: not shown or missing",
          c.database
            ? `database ${c.database}`
            : "database: not shown or missing",
          `username: ${c.user ? "available" : "missing"}`,
          `password: ${c.hasPassword ? "available" : "missing"}`,
          ...(c.ssl ? [`SSL: ${SSL[c.ssl]}`] : []),
        ]
      : []),
    ...(c.file
      ? [`file ${c.file}${c.outside ? " (outside of the workspace)" : ""}`]
      : []),
  ].join(", ");
  return [
    `${c.name}: ${c.status}`,
    ...(c.status === "BLOCKED"
      ? []
      : [
          `  ${place}`,
          `  Environment: ${c.environment}${c.environment === "Unknown" ? "" : " (inferred)"}; ${c.evidence.join("; ")}`,
        ]),
    `  From: ${c.sources.join(", ")}${c.variables.length > 0 ? `; variables ${c.variables.join(", ")}` : ""}`,
    ...(c.missing.length > 0
      ? [`  Without a value: ${c.missing.join(", ")}`]
      : []),
    ...c.notes.map(
      (n) =>
        `  ${n[0].toUpperCase()}${n.slice(1)}${/[.!?]$/.test(n) ? "" : "."}`,
    ),
    ...(c.saved ? [`  Set up already as the connection ${c.saved}.`] : []),
  ].join("\n");
}

export const dbFindConfigImpl: ToolImpl = (args, extras) =>
  explained(async () => {
    const { all, looked, notes } = await findConfigs(extras.ide);
    const search =
      typeof args.search === "string" ? args.search.trim().toLowerCase() : "";
    const shown = all.map((c) => c.shown);
    const list = search
      ? shown.filter((c) =>
          [c.name, c.environment, c.database, c.host, ...c.sources].some((v) =>
            v?.toLowerCase().includes(search),
          ),
        )
      : shown;
    const can = list.filter((c) => c.status === "COMPLETE");
    const next =
      shown.length === 0
        ? "No database configuration was found. The user can add a connection in Settings → Databases."
        : list.length === 0
          ? `Nothing fits "${search}". There are: ${shown.map((c) => c.name).join(", ")}.`
          : can.length === 0
            ? "None of them can be used as it is. Tell the user what is missing; the connection can be entered in Settings → Databases."
            : can.length === 1
              ? can[0].saved
                ? `One can be used, and it is set up: db_connect connection="${can[0].saved}".`
                : `One can be used: db_use_config config="${can[0].name}". The user sees it and decides.`
              : `AMBIGUOUS: ${can.length} can be used (${can.map((c) => `${c.name} ${c.environment}`).join(", ")}). If the user has not said which one, ask; do not choose for them.`;
    return [
      item(
        "Database configuration",
        cut(
          [
            next,
            "",
            ...list.map(describe),
            ...(notes.length > 0 ? ["", ...notes] : []),
            "",
            `Looked at ${looked.length} files${looked.length > 0 ? `: ${looked.slice(0, 20).join(", ")}${looked.length > 20 ? " …" : ""}` : ""}. Nothing was run and nothing was connected to. Values that are secret are not shown to you.`,
          ].join("\n"),
          extras,
        ),
      ),
    ];
  });

/** What the user is asked: which database, with whose login, and where that is from. */
export const planUseConfig = (args: any, ide: IDE): Promise<PlanDraft> =>
  explained(async () => {
    const { config, replaces, name } = await choose(
      ide,
      typeof args.config === "string" ? args.config : undefined,
    );
    const { shown, settings } = config;
    const warnings = [
      ...(shown.environment === "Production"
        ? ["This looks like the production database."]
        : shown.environment === "Unknown"
          ? ["It is not known whether this is a production database."]
          : shown.environment === "Staging"
            ? ["This looks like a staging database."]
            : []),
      ...(shown.outside ? ["The file is outside of the workspace."] : []),
      ...(replaces
        ? [
            `The values are other ones than those you approved for ${replaces.name}.`,
          ]
        : []),
    ];
    return {
      tool: BuiltInToolNames.DbUseConfig,
      kind: "connection",
      title: replaces
        ? "Connect with the new values"
        : "Connect to the project's database",
      approve: "Connect",
      run: {
        by: "connection",
        config: shown.name,
        token: tokenOf(settings),
        name,
        ...(replaces && { replaces: replaces.id }),
      },
      shown: {
        connection: {
          ...shown,
          as: name,
          ...(replaces && { update: true as const }),
          warnings,
        },
        effects: [
          "The connection only reads. The password is taken from the project by the editor and kept encrypted; the model does not get it.",
        ],
        effectsKnown: true,
        notes: [],
      },
    };
  });

export const dbUseConfigImpl: ToolImpl = (_args, extras) =>
  explained(async () => {
    const run = extras.plan?.run;
    // there is no way here without the plan the user has seen
    if (run?.by !== "connection")
      throw new Error("Not run: the user has to approve this first.");
    const c = await useConfig(extras.ide, run, extras.toolCallId);
    return [await connected(c)];
  });
