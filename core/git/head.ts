import * as fs from "node:fs";
import * as path from "node:path";

/** What a repository has checked out, read from its files: cheap enough for every tool call. */

/** Where a work tree keeps its git data (`.git` can be a file: worktrees, submodules). */
export function gitDirs(
  root: string,
): { own: string; common: string } | undefined {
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

const HASH = /^[0-9a-f]{40,64}$/;

/** The commit HEAD stands for, and the branch it is on. No commit: a new or unusual repository. */
export function headOf(root: string): { commit?: string; branch?: string } {
  const dirs = gitDirs(root);
  if (!dirs) return {};
  const read = (...p: string[]) => {
    try {
      return fs.readFileSync(path.join(...p), "utf8");
    } catch {
      return "";
    }
  };
  const head = read(dirs.own, "HEAD").trim();
  if (HASH.test(head)) return { commit: head };
  const ref = /^ref: (.+)$/.exec(head)?.[1];
  if (!ref) return {};
  let commit = read(dirs.common, ref).trim();
  if (!commit)
    commit =
      read(dirs.common, "packed-refs")
        .split("\n")
        .find((l) => l.endsWith(` ${ref}`))
        ?.split(" ")[0] ?? "";
  return {
    commit: HASH.test(commit) ? commit : undefined,
    branch: ref.replace(/^refs\/heads\//, ""),
  };
}
