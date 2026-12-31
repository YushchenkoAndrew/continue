/** From a configuration that was found to a connection: chosen, shown, approved, checked again, and only then used. */
import { createHash, createHmac, randomBytes } from "node:crypto";

import type { IDE } from "../..";
import { DatabaseError } from "../driver";
import { Connection, DatabaseManager } from "../manager";
import { approvedOf, profiles, rememberApproved } from "../store";
import type { DatabaseProfile } from "../types";
import { Config, discover, wholeIdentity } from "./discover";
import type { FoundConfig, Resolved } from "./types";

/** Known to this process only: what is made with it says nothing about the password it was made from. */
const KEY = randomBytes(32);
/** Whether two configurations are the same in everything, for the time between the card and the click. */
export const tokenOf = (s: Resolved) =>
  createHmac("sha256", KEY).update(wholeIdentity(s)).digest("hex").slice(0, 32);
/** The same for later. It is kept with the passwords, encrypted. */
const approvedText = (s: Resolved) =>
  createHash("sha256").update(wholeIdentity(s)).digest("hex");

export async function findConfigs(ide: IDE) {
  return discover(ide, { saved: await profiles(ide) });
}

export interface Chosen {
  config: Config & { settings: Resolved };
  /** The connection that was made from it before, and that gets the new values. */
  replaces?: DatabaseProfile;
  /** What the connection will be called. */
  name: string;
}

const usable = (all: Config[]): Chosen["config"][] =>
  all.filter(
    (c): c is Chosen["config"] => c.shown.status === "COMPLETE" && !!c.settings,
  );
const brief = (s: FoundConfig) =>
  `${s.name} (${s.environment}${s.host ? `, ${s.host}` : ""}${s.database ? `/${s.database}` : ""}${s.file ? `, ${s.file}` : ""})`;

/** The one that is named, or the only one there is. Several are never decided between here. */
export async function choose(
  ide: IDE,
  name: string | undefined,
): Promise<Chosen> {
  const { all } = await findConfigs(ide);
  const can = usable(all);
  let config: Chosen["config"] | undefined;
  if (name) {
    const wanted = name.trim().toLowerCase();
    const found = all.filter((c) => c.shown.name.toLowerCase() === wanted);
    const near =
      found.length > 0
        ? found
        : all.filter((c) =>
            c.shown.name.toLowerCase().startsWith(`${wanted}:`),
          );
    if (near.length === 0)
      throw new DatabaseError(
        `There is no configuration "${name}".${all.length > 0 ? ` There are: ${all.map((c) => c.shown.name).join(", ")}.` : " None was found in the project."}`,
        "missing",
      );
    const ok = usable(near);
    if (ok.length === 0)
      throw new DatabaseError(
        `${near[0].shown.name} cannot be used, it is ${near[0].shown.status}: ${near[0].shown.notes[0] ?? ""} The user can enter the connection in Settings → Databases.`,
        "missing",
      );
    if (ok.length > 1)
      throw new DatabaseError(
        `${name} has several: ${ok.map((c) => brief(c.shown)).join("; ")}. Name one, and ask the user which one if it is not clear.`,
        "missing",
      );
    config = ok[0];
  } else {
    if (can.length === 0)
      throw new DatabaseError(
        all.length === 0
          ? "No database configuration was found in the project. The user can add a connection in Settings → Databases."
          : `None of the configurations can be used: ${all.map((c) => `${c.shown.name} is ${c.shown.status}`).join(", ")}. The user can enter the connection in Settings → Databases.`,
        "missing",
      );
    if (can.length > 1)
      throw new DatabaseError(
        `Several databases are configured: ${can.map((c) => brief(c.shown)).join("; ")}. Do not choose for the user: ask which one is meant, then call again with config=….`,
        "missing",
      );
    config = can[0];
  }
  const known = await profiles(ide);
  const own = known.find((p) => p.source?.config === config!.shown.name);
  if (own) {
    if ((await approvedOf(ide, own.id)) === approvedText(config.settings))
      throw new DatabaseError(
        `This is the connection ${own.name}, which the user has approved already: db_connect connection="${own.name}".`,
        "missing",
      );
    return { config, replaces: own, name: own.name };
  }
  if (config.shown.saved)
    throw new DatabaseError(
      `This database is set up already, as ${config.shown.saved}: db_connect connection="${config.shown.saved}".`,
      "missing",
    );
  return { config, name: freeName(await nameFor(ide, config), known) };
}

async function nameFor(ide: IDE, c: Chosen["config"]) {
  const root = (await ide.getWorkspaceDirs())[0] ?? "";
  const folder =
    decodeURIComponent(root.replace(/\/$/, "").split("/").pop() ?? "") ||
    "project";
  const what =
    c.shown.environment === "Unknown"
      ? ""
      : ` ${c.shown.environment.toLowerCase()}`;
  return `${
    folder
      .replace(/[^\w .-]/g, "_")
      .replace(/^[^\w]+/, "")
      .slice(0, 24) || "project"
  }${what}`;
}
function freeName(name: string, known: DatabaseProfile[]) {
  const has = (n: string) =>
    known.some((p) => p.name.toLowerCase() === n.toLowerCase());
  let out = name;
  for (let i = 2; has(out); i++) out = `${name} ${i}`;
  return out;
}

/**
 * Connects with a configuration that the user has seen. It is read again, and has to be the one
 * from the card in every value. The connection is tried before anything is kept.
 */
export async function useConfig(
  ide: IDE,
  o: { config: string; token: string; name: string; replaces?: string },
  toolCallId?: string,
): Promise<Connection> {
  const m = DatabaseManager.getInstance();
  const now = (await findConfigs(ide)).all.find(
    (c) => c.shown.name === o.config,
  );
  if (!now?.settings || tokenOf(now.settings) !== o.token)
    throw new DatabaseError(
      `Not connected: ${o.config} has changed since it was shown. Look at it again.`,
      "refused",
    );
  const old = o.replaces
    ? (await profiles(ide)).find((p) => p.id === o.replaces)
    : undefined;
  const { password, ...rest } = now.settings;
  const profile = {
    ...rest,
    ...(old && { id: old.id }),
    name: o.name,
    // whatever it was: other values are another decision
    access: "read" as const,
    workspace: (await ide.getWorkspaceDirs())[0],
    source: { config: o.config },
  };
  return m.stoppable(toolCallId, async (signal) => {
    await m.test(ide, profile as DatabaseProfile, password ?? "", signal);
    const saved = await m.save(ide, profile, password ?? "");
    await rememberApproved(ide, saved.id, approvedText(now.settings!));
    return m.connect(ide, saved.id, signal);
  });
}

/** What of the source of a connection has to be the same for it to be used. */
export interface Checked {
  files: string[];
  stamp: string;
}
const stampOf = async (ide: IDE, files: string[]) => {
  // a file that is not there has no time, and that is told apart too
  const s = await ide
    .getFileStats(files)
    .catch(() => ({}) as Awaited<ReturnType<IDE["getFileStats"]>>);
  return files
    .map((f) => `${s[f]?.lastModified ?? "-"}/${s[f]?.size ?? "-"}`)
    .join(" ");
};

/** Throws when the project says something else by now than what the user has approved. */
export async function checkSource(
  ide: IDE,
  p: DatabaseProfile,
  last?: Checked,
): Promise<Checked> {
  if (last && (await stampOf(ide, last.files)) === last.stamp) return last;
  const name = p.source!.config;
  const { all } = await findConfigs(ide);
  const c = all.find((x) => x.shown.name === name);
  if (!c?.settings)
    throw new DatabaseError(
      `${p.name} was set up from ${name}, and ${c ? `that is ${c.shown.status} now: ${c.shown.notes[0] ?? ""}` : "that is not there any more"}. The old values are not used. The user can enter the connection in Settings → Databases.`,
      "connection",
    );
  if ((await approvedOf(ide, p.id)) !== approvedText(c.settings))
    throw new DatabaseError(
      `${name} has changed since the user approved ${p.name}, so the old values are not used any more. Call db_use_config config="${name}": the user looks at the new ones.`,
      "connection",
    );
  return { files: c.files, stamp: await stampOf(ide, c.files) };
}
