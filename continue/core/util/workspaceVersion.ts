import * as fs from "node:fs";
import * as path from "node:path";

import type { IDE } from "..";
import { GitRepo, listRepos } from "../git/gitCore";
import { EvidenceVersion } from "./evidence";

/**
 * Cheap versions of what tool results depend on: a counter for the files of the workspace, and the
 * state of the repositories read from a handful of file stats. No git process, no scan.
 *
 * The counter moves when the editor reports a saved, created or deleted file, when its file watcher
 * sees a change made by another program, and when a tool that can change files has run.
 */

let counter = 1;
let watched = false;

/**
 * Changes that say nothing about source: git's own files (versioned below), output, our notes. The
 * rest of `.continue` is configuration, which does change what tools return.
 */
const IGNORED =
  /(^|\/)(\.git|node_modules|\.continue\/memory|dist|out|build|coverage|\.next|\.turbo|\.cache|__pycache__)(\/|$)/;

export function workspaceChanged(uris?: string[]): void {
  if (uris && uris.length > 0 && uris.every((u) => IGNORED.test(u))) return;
  counter++;
}

/** The editor watches the workspace, so changes made outside it are reported too. */
export function setWorkspaceWatched(value: boolean): void {
  watched = value;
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

/** Where a work tree keeps its git data (`.git` can be a file: worktrees, submodules). */
function gitDirs(root: string): { own: string; common: string } | undefined {
  const dot = path.join(root, ".git");
  try {
    let own = dot;
    if (fs.statSync(dot).isFile()) {
      const m = /^gitdir: (.+)$/m.exec(fs.readFileSync(dot, "utf8"));
      if (!m) return undefined;
      own = path.resolve(root, m[1].trim());
    }
    let common = own;
    try {
      common = path.resolve(
        own,
        fs.readFileSync(path.join(own, "commondir"), "utf8").trim(),
      );
    } catch {
      /* the main work tree */
    }
    return { own, common };
  } catch {
    return undefined;
  }
}

function repoState(repo: GitRepo): { head: string; index: string } {
  const dirs = gitDirs(repo.root);
  if (!dirs) return { head: "?", index: "?" };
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
    index: stamp(path.join(dirs.own, "index")),
  };
}

export async function evidenceVersion(ide: IDE): Promise<EvidenceVersion> {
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
    watched,
  };
}
