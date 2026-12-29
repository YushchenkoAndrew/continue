import { describe, expect, it } from "vitest";

import {
  gitRedirectMessage,
  nativeGitCalls,
  userAsksForShell,
} from "./gitShell";

const calls = (cmd: string) =>
  nativeGitCalls(cmd)?.map((c) => [c.name, c.args]);

describe("nativeGitCalls", () => {
  it("maps the commands local models actually send", () => {
    expect(calls("cd focal-api 2>/dev/null || cd .")).toBeUndefined(); // no git
    expect(
      calls(
        "cd focal-api 2>/dev/null || cd .\ngit log --oneline -20\ngit branch --show-current",
      ),
    ).toEqual([
      ["git_log", { limit: 20, repo: "focal-api" }],
      ["git_branches", { repo: "focal-api" }],
    ]);
    expect(
      calls('git log --oneline -20 && echo "---" && git branch -a'),
    ).toEqual([
      ["git_log", { limit: 20 }],
      ["git_branches", {}],
    ]);
    expect(calls("git --no-pager log -n 5 | head -3")).toEqual([
      ["git_log", { limit: 5 }],
    ]);
    expect(calls("git log | head -n 7")).toEqual([["git_log", { limit: 7 }]]);
    expect(calls('git log --since="2 weeks ago" --author=Ann --all')).toEqual([
      ["git_log", { since: "2 weeks ago", author: "Ann", all_branches: true }],
    ]);
    expect(calls("git -C focal-api status -sb")).toEqual([
      ["git_status", { repo: "focal-api" }],
    ]);
    expect(calls("git rev-parse --abbrev-ref HEAD")).toEqual([
      ["git_branches", {}],
    ]);
  });

  it("maps diff, show and blame without changing their meaning", () => {
    expect(calls("git diff")).toEqual([["git_diff", { unstaged: true }]]);
    expect(calls("git diff HEAD")).toEqual([["git_diff", {}]]);
    expect(calls("git diff --cached")).toEqual([
      ["git_diff", { staged: true }],
    ]);
    expect(calls("git diff --stat")).toEqual([
      ["git_diff", { unstaged: true, patch: false }],
    ]);
    expect(calls("git diff main...topic --name-only")).toEqual([
      ["git_changed_files", { from: "main", to: "topic", merge_base: true }],
    ]);
    expect(calls("git diff main -- src/a.ts")).toEqual([
      ["git_diff", { from: "main", path: "src/a.ts" }],
    ]);
    expect(calls("git show HEAD~1 --stat")).toEqual([
      ["git_show", { rev: "HEAD~1" }],
    ]);
    expect(calls("git show abc123")).toEqual([
      ["git_show", { rev: "abc123", patch: true }],
    ]);
    expect(calls("git blame -L 10,+5 src/a.ts")).toEqual([
      ["git_blame", { start_line: 10, end_line: 14, path: "src/a.ts" }],
    ]);
  });

  it("leaves everything else to the terminal", () => {
    for (const cmd of [
      "git commit -m x",
      "git checkout main",
      "git branch new-topic",
      "git branch -D old",
      "git stash list",
      "git remote -v",
      "git log -p",
      "git log --reverse",
      "git log main..topic",
      "git log | grep fix",
      "git log | tail -5",
      "git log > log.txt",
      "git log && npm test",
      "git log $(git merge-base a b)",
      "git show HEAD:src/a.ts",
      "git status &",
      "npm run build",
      "echo git log",
      "",
    ]) {
      expect(nativeGitCalls(cmd), cmd).toBeUndefined();
    }
  });

  it("knows when the user wants the command itself", () => {
    for (const t of [
      "run git log in the terminal",
      "execute the git command for me",
      "use the shell",
      "please run `git log --oneline`",
    ]) {
      expect(userAsksForShell(t), t).toBe(true);
    }
    for (const t of [
      "Show me the last 20 commits and the current branch.",
      "what changed recently?",
    ]) {
      expect(userAsksForShell(t), t).toBe(false);
    }
  });

  it("names the calls to make", () => {
    expect(gitRedirectMessage(nativeGitCalls("git log -20")!)).toContain(
      'git_log {"limit":20}',
    );
  });
});
