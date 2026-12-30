import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  GitUserError,
  WorkspaceIde,
  clearRepoCache,
  listRepos,
  runGit,
} from "./gitCore";
import {
  gitBlame,
  gitBranches,
  gitChangedFiles,
  gitDiff,
  gitFileHistory,
  gitLog,
  gitShow,
  gitStatus,
} from "./gitOps";

/** Which repository a call is about: nested repositories, several of them, worktrees, links. */

const tmp = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "gitrepos-")),
);

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: os.devNull,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Ann",
      GIT_AUTHOR_EMAIL: "ann@example.com",
      GIT_COMMITTER_NAME: "Ann",
      GIT_COMMITTER_EMAIL: "ann@example.com",
    },
  });
}

function makeRepo(dir: string, subject: string) {
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "src", "a.ts"), `// ${subject}\n`);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", subject);
}

function ide(dirs: string[], openFile?: string): WorkspaceIde {
  return {
    getWorkspaceDirs: async () => dirs.map((d) => pathToFileURL(d).toString()),
    getCurrentFile: async () =>
      openFile
        ? { path: pathToFileURL(openFile).toString(), isUntitled: false }
        : undefined,
  };
}

// a plain folder holding one repository: the layout behind `cd focal-api && git log`
const one = path.join(tmp, "one");
const api = path.join(one, "focal-api");
// a plain folder holding two repositories
const two = path.join(tmp, "two");
const web = path.join(two, "apps", "web");
const svc = path.join(two, "svc");
// a repository with another one inside it
const outer = path.join(tmp, "outer");
const inner = path.join(outer, "libs", "inner");

beforeAll(() => {
  makeRepo(api, "api first commit");
  makeRepo(web, "web first commit");
  makeRepo(svc, "svc first commit");
  makeRepo(outer, "outer first commit");
  makeRepo(inner, "inner first commit");
  // dependencies are never searched
  makeRepo(path.join(one, "node_modules", "dep"), "dependency commit");
});

beforeEach(clearRepoCache);
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("identity of a result", () => {
  const headOfRepo = (dir: string) =>
    git(dir, "rev-parse", "HEAD").trim().slice(0, 10);

  it("every tool names the repository, its root and the commit that is checked out", async () => {
    const w = ide([one]);
    const line = `repo: focal-api at ${api} · HEAD ${headOfRepo(api)} (main)`;
    for (const [name, out] of Object.entries({
      log: gitLog(w, {}),
      show: gitShow(w, { rev: "HEAD" }),
      status: gitStatus(w, {}),
      branches: gitBranches(w, {}),
      history: gitFileHistory(w, { path: "src/a.ts" }),
      blame: gitBlame(w, { path: "src/a.ts", start_line: 1 }),
      changed: gitChangedFiles(w, {}),
    }))
      expect(await out, name).toContain(line);
  });

  it("log and show agree on HEAD: in a worktree, with packed refs, detached", async () => {
    const dir = path.join(tmp, "identity");
    makeRepo(dir, "first");
    git(dir, "commit", "-q", "--allow-empty", "-m", "second");
    const linked = path.join(dir, "wt");
    git(dir, "worktree", "add", "-q", linked, "-b", "side");
    git(linked, "commit", "-q", "--allow-empty", "-m", "on the side");
    git(dir, "pack-refs", "--all");
    clearRepoCache();
    for (const [root, subject] of [
      [dir, "second"],
      [linked, "on the side"],
    ]) {
      const head = headOfRepo(root);
      const log = await gitLog(ide([root]), { limit: 1 });
      const show = await gitShow(ide([root]), {});
      expect(log).toContain(`HEAD ${head}`);
      expect(show).toContain(`HEAD ${head}`);
      expect(log).toContain(`${head} `);
      expect(show).toMatch(new RegExp(`^commit ${head}`, "m"));
      expect(show).toContain(`subject: ${subject}`);
    }
    git(dir, "checkout", "-q", "--detach", "HEAD~1");
    expect(await gitLog(ide([dir]), {})).toContain(
      `HEAD ${headOfRepo(dir)} (detached)`,
    );
  });

  it("a filtered log says that it does not begin with HEAD", async () => {
    const dir = path.join(tmp, "filtered");
    makeRepo(dir, "touches a file");
    git(dir, "commit", "-q", "--allow-empty", "-m", "touches nothing");
    clearRepoCache();
    const log = await gitLog(ide([dir]), { path: "src/a.ts" });
    expect(log).toContain("touches a file");
    expect(log).toContain("the first commit here is not HEAD");
    expect(log).toContain(`shows HEAD ${headOfRepo(dir)}`);
    expect(await gitLog(ide([dir]), {})).not.toContain("is not HEAD");
  });
});

describe("repository detection", () => {
  it("finds a repository nested in a workspace folder that is not one", async () => {
    const log = await gitLog(ide([one]), { limit: 20 });
    expect(log).toContain(`repo: focal-api at ${api}`);
    expect(log).toContain("api first commit");
    expect(log).toContain("commits of branch main");
    expect(log).not.toContain("dependency commit");
    const status = await gitStatus(ide([one]), {});
    expect(status).toContain("current branch: main");
  });

  it("accepts paths relative to the workspace or to the nested repository", async () => {
    for (const p of [
      "focal-api/src/a.ts",
      "src/a.ts",
      path.join(api, "src/a.ts"),
    ]) {
      expect(
        await gitBlame(ide([one]), { path: p, start_line: 1 }),
        p,
      ).toContain("blame src/a.ts");
      expect(await gitFileHistory(ide([one]), { path: p }), p).toContain(
        "api first commit",
      );
    }
    // the repository folder as `path` means the whole repository
    expect(await gitLog(ide([one]), { path: "focal-api" })).toContain(
      "api first commit",
    );
  });

  it("reports ambiguity instead of picking one of several repositories", async () => {
    await expect(gitLog(ide([two]), {})).rejects.toThrow(
      /several Git repositories.*(apps\/web.*svc|svc.*apps\/web)/,
    );
    for (const repo of ["apps/web", "web", web]) {
      expect(await gitLog(ide([two]), { repo }), repo).toContain(
        "web first commit",
      );
    }
    await expect(gitLog(ide([two]), { repo: "nope" })).rejects.toThrow(
      /Unknown repository "nope".*Available/,
    );
  });

  it("uses the repository of the open file, then of a path argument", async () => {
    const open = ide([two], path.join(svc, "src/a.ts"));
    const log = await gitLog(open, {});
    expect(log).toContain("svc first commit");
    expect(log).toContain("chosen by open file");
    expect(log).toContain("other repositories in the workspace: apps/web");
    expect(await gitFileHistory(open, { path: "apps/web/src/a.ts" })).toContain(
      "web first commit",
    );
    // an explicit name wins over the open file
    expect(await gitLog(open, { repo: "web" })).toContain("web first commit");
  });

  it("keeps the workspace repository by default and the nested one for its files", async () => {
    const log = await gitLog(ide([outer]), {});
    expect(log).toContain("outer first commit");
    expect(log).toContain("chosen by workspace folder");
    expect(
      await gitLog(ide([outer], path.join(inner, "src/a.ts")), {}),
    ).toContain("inner first commit");
    expect(
      await gitBlame(ide([outer]), {
        path: "libs/inner/src/a.ts",
        start_line: 1,
      }),
    ).toContain("blame src/a.ts");
  });

  it("recognises a nested worktree, whose .git is a file", async () => {
    const root = path.join(tmp, "wt-parent");
    fs.mkdirSync(root);
    const wt = path.join(root, "feature-tree");
    git(api, "worktree", "add", "-q", wt, "-b", "feature-x");
    expect(fs.statSync(path.join(wt, ".git")).isFile()).toBe(true);
    clearRepoCache();
    const status = await gitStatus(ide([root]), {});
    expect(status).toContain("linked worktree");
    expect(status).toContain("current branch: feature-x");
  });

  it("works when the workspace is opened through a symbolic link", async () => {
    const link = path.join(tmp, "link-to-one");
    fs.symlinkSync(one, link);
    const out = await gitBlame(ide([link]), {
      path: path.join(link, "focal-api/src/a.ts"),
      start_line: 1,
    });
    expect(out).toContain("blame src/a.ts");
  });

  it("says where it looked when there is no repository", async () => {
    const plain = fs.mkdtempSync(path.join(tmp, "plain-"));
    await expect(gitStatus(ide([plain]), {})).rejects.toThrow(
      /No Git repository found/,
    );
  });

  it("a failed git command is an error, never an empty result", async () => {
    await expect(gitLog(ide([one]), { ref: "no-such-branch" })).rejects.toThrow(
      GitUserError,
    );
    await expect(gitShow(ide([one]), { rev: "deadbeef" })).rejects.toThrow(
      /not found/,
    );
    await expect(
      gitDiff(ide([one]), { from: "no-such-branch" }),
    ).rejects.toThrow(GitUserError);
  });
});

describe("branches, uncommitted files and unstaged diffs", () => {
  const dir = path.join(tmp, "branches");
  const remote = path.join(tmp, "remote");

  beforeAll(() => {
    makeRepo(remote, "upstream commit");
    git(remote, "branch", "release");
    git(tmp, "clone", "-q", remote, dir);
    git(dir, "checkout", "-q", "-b", "topic");
    fs.writeFileSync(path.join(dir, "topic.ts"), "1\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "topic work");
    git(dir, "checkout", "-q", "main");
    fs.writeFileSync(path.join(dir, "staged.ts"), "staged\n");
    git(dir, "add", "staged.ts");
    fs.writeFileSync(path.join(dir, "src/a.ts"), "// changed, not staged\n");
    fs.writeFileSync(path.join(dir, "new.ts"), "untracked\n");
  });

  it("lists local and remote branches and marks the current one", async () => {
    const out = await gitBranches(ide([dir]), {});
    expect(out).toContain("current branch: main");
    expect(out).toMatch(/\* main [0-9a-f]{10} \S+ \[origin\/main\]/);
    expect(out).toMatch(/\n {2}topic [0-9a-f]{10} .*\| topic work/);
    expect(out).toContain("local branches (2)");
    expect(out).toContain("origin/release");
    expect(out).not.toContain("origin/HEAD");
  });

  it("says detached HEAD and handles a repository without commits", async () => {
    const d = path.join(tmp, "detached");
    git(tmp, "clone", "-q", remote, d);
    git(d, "checkout", "-q", "--detach");
    expect(await gitBranches(ide([d]), {})).toContain(
      "current branch: (detached HEAD at ",
    );
    const e = fs.mkdtempSync(path.join(tmp, "unborn-"));
    git(e, "init", "-q", "-b", "main");
    expect(await gitBranches(ide([e]), {})).toContain(
      "current branch: main (no commits yet)",
    );
  });

  it("limits the list and says so", async () => {
    expect(await gitBranches(ide([dir]), { limit: 1 })).toContain(
      "local branches (newest 1, more exist)",
    );
  });

  it("changed_files without `from` lists staged, unstaged and untracked files", async () => {
    const out = await gitChangedFiles(ide([dir]), {});
    expect(out).toMatch(/staged \(1\):\n\s+A staged\.ts/);
    expect(out).toMatch(/modified, not staged \(1\):\n\s+M src\/a\.ts/);
    expect(out).toMatch(/untracked \(1\):\n\s+new\.ts/);
    const only = await gitChangedFiles(ide([dir]), { path: "src/a.ts" });
    expect(only).toContain("src/a.ts");
    expect(only).not.toContain("staged.ts");
    await expect(gitChangedFiles(ide([dir]), { to: "HEAD" })).rejects.toThrow(
      /needs `from`/,
    );
  });

  it("diff separates staged from unstaged changes", async () => {
    const unstaged = await gitDiff(ide([dir]), { unstaged: true });
    expect(unstaged).toContain("unstaged changes");
    expect(unstaged).toContain("src/a.ts");
    expect(unstaged).not.toContain("staged.ts");
    const staged = await gitDiff(ide([dir]), { staged: true });
    expect(staged).toContain("staged.ts");
    expect(staged).not.toContain("src/a.ts");
    await expect(
      gitDiff(ide([dir]), { unstaged: true, staged: true }),
    ).rejects.toThrow(/cannot be combined/);
  });

  it("log can include every branch", async () => {
    expect(await gitLog(ide([dir]), {})).not.toContain("topic work");
    expect(await gitLog(ide([dir]), { all_branches: true })).toContain(
      "topic work",
    );
  });
});

describe("a repository that was deleted a moment ago", () => {
  it("is not used any more, and Git is not said to be missing", async () => {
    const both = path.join(tmp, "both");
    makeRepo(path.join(both, "kept"), "kept first commit");
    makeRepo(path.join(both, "gone"), "gone first commit");
    const at = ide([both]);
    expect((await listRepos(at)).repos.map((r) => r.name)).toEqual([
      "gone",
      "kept",
    ]);
    fs.rmSync(path.join(both, "gone"), { recursive: true });
    // both are still remembered
    expect((await listRepos(at)).repos.map((r) => r.name)).toEqual(["kept"]);
    await expect(
      runGit(["status"], { cwd: path.join(both, "gone") }),
    ).rejects.toThrow("does not exist");
  });
});

describe("what a result leaves out, and what is unfinished", () => {
  it("a filtered log names its filters, an unfiltered one has none", async () => {
    const dir = path.join(tmp, "filters");
    makeRepo(dir, "first");
    const at = ide([dir]);
    expect(await gitLog(at, {})).not.toContain("only:");
    const none = await gitLog(at, { author: "Bob", since: "2 weeks ago" });
    expect(none).toContain('only: author contains "Bob", since 2 weeks ago');
    expect(none).toContain("No commits match.");
    expect(await gitLog(at, { grep: "fir" })).toContain(
      'only: message contains "fir"',
    );
    expect(
      await gitFileHistory(at, { path: "src/a.ts", until: "2001-01-01" }),
    ).toContain("only: until 2001-01-01");
  });

  it("the end of a shallow clone is not the beginning of the history", async () => {
    const dir = path.join(tmp, "full");
    makeRepo(dir, "one");
    git(dir, "commit", "-q", "--allow-empty", "-m", "two");
    const clone = path.join(tmp, "shallow");
    git(tmp, "clone", "-q", "--depth", "1", pathToFileURL(dir).href, clone);
    expect(await gitLog(ide([clone]), {})).toMatch(
      /two\nshowing 1-1; end of results \(shallow clone: older commits are not/,
    );
    expect(await gitLog(ide([dir]), {})).toMatch(/end of results$/);
  });

  it("a rebase or merge that has stopped is named", async () => {
    const dir = path.join(tmp, "stopped");
    makeRepo(dir, "base");
    const change = (text: string, on: string) => {
      fs.writeFileSync(path.join(dir, "src", "a.ts"), text);
      git(dir, "commit", "-qam", on);
    };
    git(dir, "checkout", "-q", "-b", "side");
    change("side\n", "side");
    git(dir, "checkout", "-q", "main");
    change("main\n", "main");
    expect(await gitStatus(ide([dir]), {})).not.toContain("in progress");
    expect(() => git(dir, "merge", "side")).toThrow();
    expect(await gitStatus(ide([dir]), {})).toMatch(
      /in progress: merge, .*conflicts \(1\)/s,
    );
    git(dir, "merge", "--abort");
    expect(() => git(dir, "rebase", "side")).toThrow();
    expect(await gitStatus(ide([dir]), {})).toContain("in progress: rebase");
  });
});
