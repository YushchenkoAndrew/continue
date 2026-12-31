import * as fs from "node:fs";
import * as path from "node:path";

import type { IDE } from "..";
import { GitRepo, listRepos } from "../git/gitCore";
import { gitDirs, headOf } from "../git/head";
import { walkDirCache } from "../indexing/walkDir";
import { BuiltInToolNames as T } from "../tools/builtIn";
import { EvidenceVersion, RepoVersion } from "./evidence";
import { findInWorkspace } from "./workspacePath";

/**
 * Cheap versions of what tool results depend on: a counter for the files of the workspace, and the
 * state of the repositories read from a handful of file stats. No git process, no scan.
 *
 * The counter moves when the editor reports a saved, created or deleted file, when its file watcher
 * sees a change made by another program, and when a tool that can change files has run.
 */

let counter = 1;
let watched = false;
let reported = false;

/**
 * Changes that say nothing about source: git's own files (versioned below), output, our notes. The
 * rest of `.continue` is configuration, which does change what tools return.
 */
const IGNORED =
  /(^|\/)(\.git|node_modules|\.continue\/memory|dist|out|build|coverage|\.next|\.turbo|\.cache|__pycache__)(\/|$)/;

interface Change {
  version: number;
  /** Without files it can have been anything. */
  uris?: string[];
  /** Files may have appeared or gone, not only changed. */
  structure: boolean;
}
const recent: Change[] = [];
const MAX_RECENT = 200;

/** `*` stands for more files than were counted. */
export function workspaceChanged(uris?: string[], structure = true): void {
  const real = uris?.filter((u) => !IGNORED.test(u));
  if (uris && uris.length > 0 && real?.length === 0) return;
  counter++;
  // or files of another branch, or of a generator, would be looked for in the old listing
  if (structure) walkDirCache.invalidate();
  recent.push({
    version: counter,
    uris: real?.length && !real.includes("*") ? real : undefined,
    structure,
  });
  if (recent.length > MAX_RECENT) recent.shift();
}

/** Where the workspace is now. The same number later on: nothing has changed that anybody has seen. */
export const workspaceCounter = () => counter;
/**
 * Whether changes from outside of the editor are seen too. Only once one was: where the system has no
 * watchers left, the editor says nothing about it, and silence would be taken for "nothing changed".
 */
export const isWatched = () => watched && reported;
/** The watcher of the editor has told about a change. */
export const watcherReported = () => void (reported = true);

/** What changed after `version`, or undefined when that is not known. */
export function changedSince(
  version: number,
): { files: string[]; structure: boolean } | undefined {
  const after = recent.filter((c) => c.version > version);
  if (after.length !== counter - version || after.some((c) => !c.uris))
    return undefined;
  return {
    files: [...new Set(after.flatMap((c) => c.uris!))],
    structure: after.some((c) => c.structure),
  };
}

/** The plan and the notes are ours; tests and checks write next to the code, which is watched. */
const HARMLESS = new Set<string>([
  T.UpdatePlan,
  T.SaveTaskState,
  T.UpdateProjectMemory,
]);
const WATCHED_ONLY = new Set<string>([T.RunTests, T.RunChecks]);

/** A tool that is not read-only has run: results from before it may be out of date. */
export async function toolChangedWorkspace(
  ide: IDE,
  tool: string,
  args?: any,
): Promise<void> {
  if (HARMLESS.has(tool) || (watched && WATCHED_ONLY.has(tool))) return;
  const file =
    tool === T.CreateNewFile && typeof args?.filepath === "string"
      ? await findInWorkspace(args.filepath, ide).then(
          (f) => f.uri,
          () => undefined,
        )
      : undefined;
  workspaceChanged(file ? [file] : undefined);
}

/** The editor watches the workspace, so changes made outside it are reported too. */
export function setWorkspaceWatched(value: boolean): void {
  watched = value;
  if (!value) reported = false;
}

function stamp(file: string): string {
  try {
    const s = fs.statSync(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return "-";
  }
}

const MAX_REF_DIRS = 300;

/**
 * Branches, tags and remotes, also nested ones (`feature/x`): git writes a ref by renaming a lock
 * file in its directory, so the times of the directories tell. Loose refs only; packed-refs is
 * stamped on its own.
 */
function refDirs(root: string): string {
  let newest = 0;
  let seen = 0;
  const pending = [root];
  while (pending.length > 0 && seen < MAX_REF_DIRS) {
    const dir = pending.pop()!;
    seen++;
    try {
      newest = Math.max(newest, fs.statSync(dir).mtimeMs);
      for (const e of fs.readdirSync(dir, { withFileTypes: true }))
        if (e.isDirectory()) pending.push(path.join(dir, e.name));
    } catch {
      /* no such refs */
    }
  }
  return `${newest}/${seen}`;
}

function repoState(repo: GitRepo): Omit<RepoVersion, "root"> {
  const dirs = gitDirs(repo.root);
  if (!dirs) return { commit: "?", head: "?", index: "?" };
  let head = "";
  try {
    head = fs.readFileSync(path.join(dirs.own, "HEAD"), "utf8").trim();
    const ref = /^ref: (.+)$/.exec(head)?.[1];
    if (ref) {
      try {
        head += fs.readFileSync(path.join(dirs.common, ref), "utf8").trim();
      } catch {
        /* packed, or no commit yet: covered by the stamps below */
      }
    }
  } catch {
    head = "?";
  }
  const refs = [
    ...["packed-refs", "FETCH_HEAD"].map((f) =>
      stamp(path.join(dirs.common, f)),
    ),
    refDirs(path.join(dirs.common, "refs")),
  ].join(",");
  return {
    head: `${head}|${stamp(path.join(dirs.own, "logs/HEAD"))}|${refs}`,
    commit: headOf(repo.root).commit ?? `?${head}`,
    index: stamp(path.join(dirs.own, "index")),
  };
}

/** `since`: also say what changed after that state of the workspace, as far as that is known. */
export async function evidenceVersion(
  ide: IDE,
  since?: number,
): Promise<EvidenceVersion> {
  let repos: GitRepo[] = [];
  try {
    repos = (await listRepos(ide)).repos;
  } catch {
    // no git: nothing git-related will be reused either, the tools fail on their own
  }
  const states = repos.map((r) => ({ root: r.root, ...repoState(r) }));
  return {
    workspace: counter,
    gitHead: states.map((s) => `${s.root}@${s.head}`).join(";"),
    gitIndex: states.map((s) => s.index).join(";"),
    repos: states,
    watched,
    ...(since !== undefined ? { changed: changedSince(since) } : {}),
  };
}
