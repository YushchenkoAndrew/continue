import { redactSecretText } from "../tools/memory/memoryStore";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import type { IDE } from "..";
import { dropResults } from "./evidenceStore";
import { listRepos } from "../git/gitCore";
import {
  getSessionRuntimePath,
  getSessionsListPath,
  getTasksFolderPath,
} from "./paths";
import {
  isUnfinished,
  ledgerFromRuntime,
  lostSince,
  readLedger,
  summaryOf,
  TaskLedger,
  TaskSummary,
} from "./taskLedger";

/**
 * Task ledgers on disk: one JSON file per task in `<continue home>/tasks/<workspace>/<id>.json`,
 * next to the sessions and like them only on this machine. Every write replaces the file in one
 * step, an older state never replaces a newer one, and a file that cannot be read is set aside
 * instead of being overwritten.
 */

const MAX_FINISHED = 60;
const ABANDON_AFTER_MS = 45 * 24 * 60 * 60 * 1000;
/** A finished task can be asked about for a while. */
const EVIDENCE_AFTER_END_MS = 3 * 24 * 60 * 60 * 1000;
const ID = /^[\w-]{1,80}$/;

export interface WorkspaceIdentity {
  /** Stable for the same set of folders, whatever order they are opened in. */
  id: string;
  /** Roots of its repositories. */
  repos: string[];
}

export function workspaceIdOf(dirs: string[]): string {
  const key = dirs
    .map((d) => d.replace(/\/+$/, ""))
    .sort()
    .join("\n");
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

export async function workspaceIdentity(ide: IDE): Promise<WorkspaceIdentity> {
  const id = workspaceIdOf(await ide.getWorkspaceDirs());
  try {
    return { id, repos: (await listRepos(ide)).repos.map((r) => r.root) };
  } catch {
    return { id, repos: [] };
  }
}

function folder(workspace: string): string {
  if (!ID.test(workspace)) throw new Error("invalid workspace id");
  return path.join(getTasksFolderPath(), workspace);
}

const BEFORE = ".before";

function fileOf(workspace: string, id: string): string {
  if (!ID.test(id)) throw new Error("invalid task id");
  return path.join(folder(workspace), `${id}.json`);
}

function read(file: string): TaskLedger | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  try {
    const ledger = readLedger(JSON.parse(raw));
    if (ledger) return ledger;
  } catch {
    /* damaged */
  }
  try {
    fs.renameSync(file, `${file}.unreadable`);
  } catch {
    /* leave it */
  }
  // damaged: go on from the state before it
  try {
    const earlier = readLedger(
      JSON.parse(fs.readFileSync(`${file}${BEFORE}`, "utf8")),
    );
    if (!earlier) return undefined;
    writeAtomically(file, JSON.stringify(earlier));
    return earlier;
  } catch {
    return undefined;
  }
}

function writeAtomically(file: string, text: string) {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd); // a crash must leave the old file or the new one, not an empty one
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

/**
 * The key of a call is its arguments. A command or an address can hold a password, which has no
 * place on the disk; such a call is not recognised after a restart, and is simply made again.
 */
const forDisk = (t: TaskLedger): TaskLedger => ({
  ...t,
  ops: t.ops.map((o) =>
    /^git_/.test(o.tool) ? o : { ...o, key: redactSecretText(o.key) },
  ),
});

export function saveTask(ledger: TaskLedger): { saved: boolean } {
  const valid = readLedger(ledger);
  if (!valid) return { saved: false };
  const file = fileOf(valid.workspace, valid.id);
  const stored = fs.existsSync(file) ? read(file) : undefined;
  if (stored && stored.rev > valid.rev) return { saved: false };
  if (stored) {
    const lost = lostSince(stored, valid);
    if (lost) {
      console.warn(`Task ${valid.id}: the new state was not saved, ${lost}`);
      return { saved: false };
    }
    // the last state that was good, for when this one is not
    if (stored.rev < valid.rev) fs.copyFileSync(file, `${file}${BEFORE}`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeAtomically(file, JSON.stringify(forDisk(valid)));
  return { saved: true };
}

export function loadTask(
  workspace: string,
  id: string,
): TaskLedger | undefined {
  return read(fileOf(workspace, id));
}

function all(workspace: string): TaskLedger[] {
  let names: string[];
  try {
    names = fs.readdirSync(folder(workspace));
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith(".json"))
    .map((n) => read(path.join(folder(workspace), n)))
    .filter((t): t is TaskLedger => !!t && t.workspace === workspace)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** The unfinished tasks of a workspace, the one worked on last first. */
export function unfinishedTasks(
  workspace: string,
  now = Date.now(),
): TaskSummary[] {
  const tasks = all(workspace);
  const finished = tasks.filter((t) => !isUnfinished(t));
  for (const t of finished.slice(MAX_FINISHED))
    for (const end of ["", BEFORE])
      fs.rmSync(`${fileOf(workspace, t.id)}${end}`, { force: true });
  // nobody goes on with these; what they looked up is of no use to another task
  for (const t of tasks)
    if (
      now - t.updatedAt > ABANDON_AFTER_MS ||
      (!isUnfinished(t) &&
        (t.status === "abandoned" || now - t.updatedAt > EVIDENCE_AFTER_END_MS))
    )
      dropResults(workspace, t.id);
  return tasks
    .filter((t) => isUnfinished(t) && now - t.updatedAt < ABANDON_AFTER_MS)
    .map(summaryOf);
}

const IMPORT_MARK = ".sessions-imported";
const MAX_IMPORTED = 10;

/**
 * Once per workspace: tasks that were cut off or left open before tasks were recorded become
 * tasks. Until then only their own conversation knew about them.
 */
export function importSessionTasks(
  workspace: string,
  dirs: string[],
  now = Date.now(),
): number {
  const mark = path.join(folder(workspace), IMPORT_MARK);
  if (fs.existsSync(mark)) return 0;
  fs.mkdirSync(folder(workspace), { recursive: true, mode: 0o700 });
  fs.writeFileSync(mark, "");
  const plain = (d: string) => {
    try {
      return (d.startsWith("file:") ? fileURLToPath(d) : d).replace(/\/+$/, "");
    } catch {
      return d;
    }
  };
  const open = new Set(dirs.map(plain));
  const recorded = new Set(all(workspace).flatMap((t) => t.sessions));
  let imported = 0;
  try {
    const sessions = JSON.parse(
      fs.readFileSync(getSessionsListPath(), "utf8"),
    ) as { sessionId?: string; workspaceDirectory?: string }[];
    const found = sessions
      .filter(
        (s) =>
          s.sessionId &&
          !recorded.has(s.sessionId) &&
          open.has(plain(s.workspaceDirectory ?? "")),
      )
      .map((s) => {
        try {
          const rt = JSON.parse(
            fs.readFileSync(getSessionRuntimePath(s.sessionId!), "utf8"),
          );
          return ledgerFromRuntime(rt, workspace);
        } catch {
          return undefined; // no runtime state, or not one we can read
        }
      })
      .filter(
        (t): t is TaskLedger => !!t && now - t.updatedAt < ABANDON_AFTER_MS,
      )
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_IMPORTED);
    for (const t of found)
      if (ID.test(t.id) && !fs.existsSync(fileOf(workspace, t.id)))
        imported += saveTask(t).saved ? 1 : 0;
  } catch {
    // nothing to import
  }
  return imported;
}

/** How the tasks of a workspace ended, for the activity report. */
export function taskOutcomes(workspace: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of all(workspace)) out[t.status] = (out[t.status] ?? 0) + 1;
  return out;
}
