import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  GitUserError,
  assertSafeDate,
  assertSafeRev,
  buildGitArgs,
  clean,
  gitEnv,
  isNoisyPath,
  isSecretPath,
  parseBlamePorcelain,
  parseLog,
  parseNameStatusZ,
  parseNumstatZ,
  parseStatusV2,
  repoRelativePath,
  runGit,
} from "./gitCore";

describe("parseStatusV2", () => {
  it("parses branch headers, changes, renames, untracked and conflicts", () => {
    const text = [
      "# branch.oid 0123456789abcdef0123456789abcdef01234567",
      "# branch.head main",
      "# branch.upstream origin/main",
      "# branch.ab +2 -1",
      "1 .M N... 100644 100644 100644 aaa bbb src/a b.ts",
      "1 M. N... 100644 100644 100644 aaa bbb src/staged.ts",
      "1 MM N... 100644 100644 100644 aaa bbb both.ts",
      "2 R. N... 100644 100644 100644 aaa bbb R100 new name.ts",
      "old name.ts",
      "u UU N... 100644 100644 100644 100644 aaa bbb ccc conflict.ts",
      "? new file.ts",
      "",
    ].join("\0");
    const s = parseStatusV2(text);
    expect(s.head).toBe("main");
    expect(s.upstream).toBe("origin/main");
    expect([s.ahead, s.behind]).toEqual([2, 1]);
    expect(s.unstaged.map((e) => e.path)).toEqual(["src/a b.ts", "both.ts"]);
    expect(s.staged.map((e) => `${e.code}:${e.path}`)).toEqual([
      "M:src/staged.ts",
      "M:both.ts",
      "R:new name.ts",
    ]);
    expect(s.staged[2].from).toBe("old name.ts");
    expect(s.conflicts).toEqual(["conflict.ts"]);
    expect(s.untracked).toEqual(["new file.ts"]);
  });

  it("recognises a detached HEAD and an empty repository", () => {
    const s = parseStatusV2(
      "# branch.oid (initial)\0# branch.head (detached)\0",
    );
    expect(s.head).toBe("(detached)");
    expect(s.oid).toBe("(initial)");
  });
});

describe("diff parsers", () => {
  it("parses name-status with renames, tolerating a leading newline", () => {
    const r = parseNameStatusZ("\nM\0a.ts\0R100\0old.ts\0new.ts\0A\0b.ts\0");
    expect(r).toEqual([
      { status: "M", path: "a.ts" },
      { status: "R", from: "old.ts", path: "new.ts" },
      { status: "A", path: "b.ts" },
    ]);
  });

  it("parses numstat including renames and binary files", () => {
    const m = parseNumstatZ(
      "3\t1\ta.ts\0-\t-\timg.png\x005\t0\t\0old.ts\0new.ts\0",
    );
    expect(m.get("a.ts")).toEqual({ added: 3, deleted: 1, binary: false });
    expect(m.get("img.png")).toEqual({ binary: true });
    expect(m.get("new.ts")).toEqual({ added: 5, deleted: 0, binary: false });
  });

  it("parses log records and keeps bodies", () => {
    const h = "a".repeat(40);
    const rec =
      [
        h,
        "Ann",
        "2026-12-01T10:00:00+02:00",
        "b".repeat(40),
        "subject",
        "line1\nline2\n",
      ].join("\x1f") + "\x1e\n";
    const e = parseLog(rec + rec)[1];
    expect(e).toMatchObject({
      author: "Ann",
      date: "2026-12-01",
      subject: "subject",
    });
    expect(e.body).toBe("line1\nline2");
    expect(e.parents).toHaveLength(1);
  });

  it("parses line-porcelain blame, including uncommitted lines", () => {
    const h = "c".repeat(40);
    const z = "0".repeat(40);
    const text = [
      `${h} 3 3 1`,
      "author Bob",
      "author-time 1700000000",
      "summary fix it",
      "filename x.ts",
      "\tconst a = 1;",
      `${z} 4 4 1`,
      "author Not Committed Yet",
      "author-time 1700000001",
      "summary Version of x.ts",
      "filename x.ts",
      "\tlet b;",
      "",
    ].join("\n");
    const l = parseBlamePorcelain(text);
    expect(l).toHaveLength(2);
    expect(l[0]).toMatchObject({
      line: 3,
      author: "Bob",
      summary: "fix it",
      text: "const a = 1;",
      uncommitted: false,
    });
    expect(l[1].uncommitted).toBe(true);
  });
});

describe("read-only enforcement", () => {
  it.each([
    "commit",
    "reset",
    "checkout",
    "clean",
    "stash",
    "fetch",
    "pull",
    "push",
    "merge",
    "rebase",
    "config",
    "gc",
    "remote",
    "branch",
    "tag",
    "add",
    "rm",
    "restore",
    "switch",
    "am",
    "apply",
    "cherry-pick",
    "ls-remote",
    "clone",
    "init",
  ])("refuses git %s", (sub) => {
    expect(() => buildGitArgs([sub])).toThrow(GitUserError);
  });

  it("refuses options that write files or run programs", () => {
    for (const bad of [
      "--output=/tmp/x",
      "--ext-diff",
      "--textconv",
      "-c",
      "--upload-pack=x",
      "--git-dir=/x",
      "-O/tmp/orders",
    ]) {
      expect(() => buildGitArgs(["diff", bad])).toThrow(GitUserError);
    }
  });

  it("does not inspect what follows the -- separator (literal paths)", () => {
    expect(() => buildGitArgs(["diff", "--", "--output=x"])).not.toThrow();
  });

  it("always adds the hardening options and a safe environment", () => {
    const a = buildGitArgs(["status"]);
    expect(a).toContain("core.fsmonitor=false");
    expect(a).toContain("--no-optional-locks");
    const env = gitEnv({
      GIT_DIR: "/evil",
      GIT_EXTERNAL_DIFF: "x",
      PATH: "/bin",
    });
    expect(env.GIT_DIR).toBeUndefined();
    expect(env.GIT_EXTERNAL_DIFF).toBeUndefined();
    expect(env.GIT_NO_LAZY_FETCH).toBe("1");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GIT_LITERAL_PATHSPECS).toBe("1");
  });

  it("never runs input through a shell", async () => {
    // a revision-looking string with shell syntax is rejected by validation, and even as a literal
    // path argument it is just a name to git
    expect(() => assertSafeRev("HEAD; touch /tmp/pwned")).toThrow(GitUserError);
    expect(() => assertSafeRev("$(id)")).toThrow(GitUserError);
    // a fresh folder that is not inside any repository, whatever checkout the tests run from
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gitcore-norepo-"));
    const marker = path.join(dir, "pwned_by_test");
    try {
      await expect(
        runGit(["log", "--", `; touch ${marker}`], {
          cwd: dir,
          timeoutMs: 5000,
        }),
      ).rejects.toBeInstanceOf(GitUserError); // not a repository: an error, not a command
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("validation", () => {
  it("accepts ordinary revisions and refuses options, ranges and odd characters", () => {
    for (const ok of [
      "HEAD",
      "HEAD~3",
      "main",
      "origin/feature/x-1",
      "v1.2.3",
      "abc1234",
      "@{u}",
      "HEAD^2",
      "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
    ]) {
      expect(assertSafeRev(ok)).toBe(ok);
    }
    for (const bad of [
      "",
      "-x",
      "--all",
      "a..b",
      "a b",
      "a:b",
      ":/foo",
      "a\nb",
      "x;y",
      "a*",
      "a?",
      "a[b",
      "~x",
      "dir/",
    ]) {
      expect(() => assertSafeRev(bad)).toThrow(GitUserError);
    }
  });

  it("accepts dates and refuses options", () => {
    expect(assertSafeDate("2 weeks ago", "since")).toBe("2 weeks ago");
    expect(assertSafeDate("2026-12-01", "since")).toBe("2026-12-01");
    expect(() => assertSafeDate("--all", "since")).toThrow(GitUserError);
    expect(() => assertSafeDate("1; rm", "since")).toThrow(GitUserError);
  });

  it("keeps paths inside the workspace and the repository", () => {
    const repo = {
      root: "/w/proj",
      workspaceDir: "/w/proj",
      name: "proj",
      isLinkedWorktree: false,
    };
    const dirs = ["/w/proj"];
    expect(repoRelativePath(repo, dirs, "src/a.ts")).toBe("src/a.ts");
    expect(repoRelativePath(repo, dirs, "/w/proj/src/a.ts")).toBe("src/a.ts");
    expect(repoRelativePath(repo, dirs, "file:///w/proj/src/a.ts")).toBe(
      "src/a.ts",
    );
    for (const bad of [
      "../x",
      "/etc/passwd",
      "src/../../x",
      "",
      "file:///etc/passwd",
    ]) {
      expect(() => repoRelativePath(repo, dirs, bad)).toThrow(GitUserError);
    }
    // inside the repository but outside every workspace folder
    expect(() =>
      repoRelativePath(
        { ...repo, workspaceDir: "/w/proj/pkg/a" },
        ["/w/proj/pkg/a"],
        "/w/proj/pkg/b/x.ts",
      ),
    ).toThrow(GitUserError);
  });

  it("recognises secret-like and noisy files", () => {
    for (const p of [
      ".env",
      ".env.local",
      "config/.env.production",
      "id_rsa",
      "keys/server.pem",
      "a/b.key",
      ".npmrc",
      "credentials.json",
      "secrets.yaml",
      ".aws/config",
      "terraform.tfstate",
      "prod.tfvars",
    ]) {
      expect(isSecretPath(p), p).toBe(true);
    }
    for (const p of [
      ".env.example",
      "id_rsa.pub",
      "src/keyboard.ts",
      "README.md",
      "src/secret-santa.ts",
      "monkey.ts",
    ]) {
      expect(isSecretPath(p), p).toBe(false);
    }
    expect(isNoisyPath("package-lock.json")).toBe(true);
    expect(isNoisyPath("web/dist/app.js")).toBe(true);
    expect(isNoisyPath("src/app.ts")).toBe(false);
  });

  it("cleans control characters and truncates", () => {
    expect(clean("a\u0000b\u001b[31mc\r\n", 100)).toBe("ab[31mc\n");
    expect(clean("x".repeat(50), 10)).toHaveLength(10);
  });
});
