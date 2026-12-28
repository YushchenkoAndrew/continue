import * as fs from "node:fs";
import * as path from "node:path";

import { getContinueGlobalPath } from "../../util/paths";
import { Permission } from "./types";

/** What the user decided about one script. */
export interface TrustEntry {
  decision: "approved" | "rejected";
  /** What was approved, or what was asked for when it was rejected. */
  permissions: Permission[];
  /** Hash of the code at that time; only to tell the user that it changed. */
  hash: string;
  disabled?: boolean;
  at: number;
}

/** One file on this machine, outside every workspace: a repository cannot approve its own tools. */
const file = () => path.join(getContinueGlobalPath(), "custom-tools.json");

export function readTrust(): Record<string, TrustEntry> {
  try {
    const data = JSON.parse(fs.readFileSync(file(), "utf8"));
    return Object.fromEntries(
      Object.entries<TrustEntry>(data.tools ?? {}).filter(
        ([, e]) =>
          (e?.decision === "approved" || e?.decision === "rejected") &&
          Array.isArray(e.permissions),
      ),
    );
  } catch {
    return {}; // nothing decided yet, or not readable: everything has to be approved again
  }
}

export function writeTrust(tool: string, entry: TrustEntry | undefined): void {
  const tools = readTrust();
  if (entry) tools[tool] = entry;
  else delete tools[tool];
  const target = file();
  const temp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ version: 1, tools }, null, 2), {
    mode: 0o600,
  });
  fs.renameSync(temp, target);
}
