/**
 * What is kept about capabilities, on this machine and outside every workspace, so that neither a
 * repository nor a tool of the agent can write it: what was installed and approved, earlier
 * versions, drafts, and which version of a skill a task works with.
 *
 *   ~/.continue/capabilities.json          the record
 *   ~/.continue/capability-store/<hash>    files of each version that was installed or read
 *   ~/.continue/capability-drafts/<workspace>/<kind>/<name>/
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getContinueGlobalPath } from "../util/paths";
import type {
  ChangeAction,
  Check,
  Files,
  Kind,
  Scope,
  VersionEntry,
} from "./types";

export interface Installed {
  kind: Kind;
  name: string;
  scope: Scope;
  /** Version and content that the user approved. */
  version: string;
  hash: string;
  disabled?: boolean;
  installedAt: number;
  lastUsedAt?: number;
  history: VersionEntry[];
}
export interface AuditEntry {
  at: number;
  action: ChangeAction | "update" | "reject" | "approve";
  kind: Kind;
  name: string;
  scope?: Scope;
  version?: string;
  hash?: string;
  permissions?: string[];
}
interface Record_ {
  version: 1;
  /** By the path of the main file. */
  installed: Record<string, Installed>;
  audit: AuditEntry[];
  /** Task, then path of the skill: the version it began with. */
  pins: Record<string, Record<string, string>>;
}

const MAX_HISTORY = 10;
const MAX_AUDIT = 300;
const MAX_PINNED_TASKS = 60;

const home = (...p: string[]) => path.join(getContinueGlobalPath(), ...p);
const recordFile = () => home("capabilities.json");

export function hashOf(files: Files): string {
  const h = createHash("sha256");
  for (const f of Object.keys(files).sort())
    h.update(JSON.stringify([f, files[f]]));
  return h.digest("hex").slice(0, 32);
}

function writeAtomically(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text, { mode: 0o600 });
  fs.renameSync(temp, file);
}

export function readRecord(): Record_ {
  try {
    const r = JSON.parse(fs.readFileSync(recordFile(), "utf8"));
    return {
      version: 1,
      installed: r.installed ?? {},
      audit: Array.isArray(r.audit) ? r.audit : [],
      pins: r.pins ?? {},
    };
  } catch {
    // nothing yet, or not readable: then nothing counts as approved
    return { version: 1, installed: {}, audit: [], pins: {} };
  }
}

/** Reads, changes and writes in one go, so that two windows do not undo each other. */
export function changeRecord(change: (r: Record_) => void): void {
  const r = readRecord();
  change(r);
  r.audit.splice(0, r.audit.length - MAX_AUDIT);
  const tasks = Object.keys(r.pins);
  for (const t of tasks.slice(0, Math.max(0, tasks.length - MAX_PINNED_TASKS)))
    delete r.pins[t];
  for (const i of Object.values(r.installed))
    i.history.splice(0, i.history.length - MAX_HISTORY);
  writeAtomically(recordFile(), JSON.stringify(r, null, 1));
  forgetVersions(r);
}

// ------------------------------------------------------------------ versions

const versionFile = (hash: string) =>
  home("capability-store", `${path.basename(hash)}.json`);

export function keepVersion(files: Files): string {
  const hash = hashOf(files);
  if (!fs.existsSync(versionFile(hash)))
    writeAtomically(versionFile(hash), JSON.stringify(files));
  return hash;
}

export function readVersion(hash: string): Files | undefined {
  try {
    const files = JSON.parse(fs.readFileSync(versionFile(hash), "utf8"));
    return hashOf(files) === hash ? files : undefined;
  } catch {
    return undefined;
  }
}

/** Versions nothing refers to any more. Those of the last day may just be about to be. */
function forgetVersions(r: Record_) {
  const wanted = new Set([
    ...Object.values(r.installed).flatMap((i) => [
      i.hash,
      ...i.history.map((h) => h.hash),
    ]),
    ...Object.values(r.pins).flatMap((p) => Object.values(p)),
  ]);
  const dir = home("capability-store");
  try {
    for (const f of fs.readdirSync(dir)) {
      if (wanted.has(f.replace(/\.json$/, ""))) continue;
      const file = path.join(dir, f);
      if (Date.now() - fs.statSync(file).mtimeMs > 86_400_000)
        fs.rmSync(file, { force: true });
    }
  } catch {
    // no folder yet
  }
}

// ------------------------------------------------------------------ folders of files

export const LIMITS = { files: 20, file: 100_000, all: 256_000, drafts: 20 };
const PART = /^[\w][\w. -]{0,80}$/;

/** What is wrong with the names and sizes of a package. */
export function fileProblems(files: Files): string[] {
  const problems: string[] = [];
  const names = Object.keys(files);
  if (names.length > LIMITS.files)
    problems.push(`more than ${LIMITS.files} files`);
  let all = 0;
  for (const f of names) {
    const parts = f.split("/");
    if (parts.length > 4 || !parts.every((p) => PART.test(p)))
      problems.push(
        `"${f}" is not a usable path; use names like references/patterns.md`,
      );
    const size = Buffer.byteLength(files[f]);
    all += size;
    if (size > LIMITS.file)
      problems.push(`${f} is larger than ${LIMITS.file / 1000} kB`);
    if (files[f].includes("\0")) problems.push(`${f} is not text`);
  }
  if (all > LIMITS.all)
    problems.push(`all files together are larger than ${LIMITS.all / 1000} kB`);
  return problems;
}

/** All text files of a folder; what a package cannot have is left out. */
export function readFolder(dir: string): Files {
  const files: Files = {};
  const walk = (at: string, prefix: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(at, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith(".") || Object.keys(files).length >= LIMITS.files)
        continue;
      const file = path.join(at, e.name);
      try {
        const s = fs.statSync(file); // a home can be made of links
        if (s.isDirectory()) {
          if (depth < 4) walk(file, `${prefix}${e.name}/`, depth + 1);
        } else if (s.size <= LIMITS.file) {
          const text = fs.readFileSync(file, "utf8");
          if (!text.includes("\0")) files[prefix + e.name] = text;
        }
      } catch {
        // a link to nothing
      }
    }
  };
  walk(dir, "", 1);
  return files;
}

export function writeFolder(dir: string, files: Files) {
  for (const [f, text] of Object.entries(files)) {
    const file = path.join(dir, ...f.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}

// ------------------------------------------------------------------ drafts

export interface Draft {
  kind: Kind;
  name: string;
  /** Path of the main file of the one it is a new version of. */
  replaces?: string;
  /** Content that the result below is about. */
  hash: string;
  description: string;
  version: string;
  checks: Check[];
  permissions?: string[];
  /** Content the user said no to. */
  rejected?: string;
  createdAt: number;
  updatedAt: number;
}

const NOTE = "draft.json";
const draftRoot = (workspace: string) =>
  home("capability-drafts", path.basename(workspace));
export const draftDir = (workspace: string, kind: Kind, name: string) =>
  path.join(draftRoot(workspace), kind, name);

export function readDraft(
  workspace: string,
  kind: Kind,
  name: string,
): { draft: Draft; files: Files } | undefined {
  const dir = draftDir(workspace, kind, name);
  try {
    const draft: Draft = JSON.parse(
      fs.readFileSync(path.join(dir, NOTE), "utf8"),
    );
    return { draft, files: readFolder(path.join(dir, "files")) };
  } catch {
    return undefined;
  }
}

export function writeDraft(workspace: string, draft: Draft, files?: Files) {
  const dir = draftDir(workspace, draft.kind, draft.name);
  if (files) {
    fs.rmSync(path.join(dir, "files"), { recursive: true, force: true });
    writeFolder(path.join(dir, "files"), files);
  }
  writeAtomically(path.join(dir, NOTE), JSON.stringify(draft, null, 1));
}

export function removeDraft(workspace: string, kind: Kind, name: string) {
  fs.rmSync(draftDir(workspace, kind, name), { recursive: true, force: true });
}

export function allDrafts(workspace: string): Draft[] {
  const out: Draft[] = [];
  for (const kind of ["skill", "tool", "workflow"] as const) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(draftRoot(workspace), kind));
    } catch {
      continue;
    }
    for (const n of names) {
      const d = readDraft(workspace, kind, n);
      if (d) out.push(d.draft);
    }
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}
