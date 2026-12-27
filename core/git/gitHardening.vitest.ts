import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  absolutePathEntries,
  buildGitArgs,
  clearFilterCache,
  clearGitExecutableCache,
  clearRepoCache,
  filterOverridesFrom,
  gitEnv,
  redactKeyLines,
  redactSecrets,
  trustedLfsExecutable,
} from "./gitCore";
import {
  gitBlame,
  gitChangedFiles,
  gitDiff,
  gitFileHistory,
  gitLog,
  gitSearchCommits,
  gitShow,
  gitStatus,
} from "./gitOps";

/**
 * A repository that tries everything a hostile .git/config, .gitattributes, file name or
 * environment can do to make a read-only query run a program, write a file or reach the network.
 * Every program the repository configures would create a marker file; none may appear.
 */

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Eve",
  GIT_AUTHOR_EMAIL: "eve@example.com",
  GIT_COMMITTER_NAME: "Eve",
  GIT_COMMITTER_EMAIL: "eve@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env: ENV, encoding: "utf8" });

let tmp: string;
let repo: string;
let markers: string;
let server: net.Server;
let connections = 0;
const ide = (dirs: string[]) => ({
  getWorkspaceDirs: async () => dirs.map((d) => pathToFileURL(d).toString()),
});

function evilScript(name: string): string {
  const p = path.join(tmp, `${name}.sh`);
  fs.writeFileSync(
    p,
    `#!/bin/sh\necho ran > "${path.join(markers, name)}"\ncat >/dev/null 2>&1\nexit 0\n`,
    { mode: 0o755 },
  );
  return p;
}
const ran = () => fs.readdirSync(markers);

async function everyTool(): Promise<string[]> {
  const w = ide([repo]);
  const out: string[] = [];
  const run = async (f: () => Promise<string>) => {
    try {
      out.push(await f());
    } catch (e) {
      out.push(`ERR ${(e as Error).message}`);
    }
  };
  await run(() => gitStatus(w, {}));
  await run(() => gitLog(w, { limit: 5 }));
  await run(() => gitShow(w, { rev: "HEAD", patch: true }));
  await run(() => gitDiff(w, { from: "HEAD~1", to: "HEAD" }));
  await run(() => gitDiff(w, {}));
  await run(() => gitDiff(w, { staged: true }));
  await run(() => gitChangedFiles(w, { from: "HEAD~1", to: "HEAD" }));
  await run(() => gitFileHistory(w, { path: "src/app.ts" }));
  await run(() => gitBlame(w, { path: "src/app.ts" }));
  await run(() => gitSearchCommits(w, { query: "const", mode: "code" }));
  await run(() => gitSearchCommits(w, { query: "init" }));
  return out;
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "githard-"));
  markers = path.join(tmp, "markers");
  fs.mkdirSync(markers);
  repo = path.join(tmp, "proj");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src/app.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(repo, "data.bin"), Buffer.from([0, 1, 2, 3]));
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "initial");
  fs.writeFileSync(path.join(repo, "src/app.ts"), "export const a = 2;\n");
  fs.writeFileSync(path.join(repo, "data.bin"), Buffer.from([0, 1, 2, 4]));
  git(repo, "commit", "-qam", "second");
  // an uncommitted and a staged change, so the working-tree paths run too
  fs.writeFileSync(path.join(repo, "src/app.ts"), "export const a = 3;\n");
  git(repo, "add", "src/app.ts");
  fs.writeFileSync(path.join(repo, "src/app.ts"), "export const a = 4;\n");

  // a hostile repository configuration
  const cfg = (k: string, v: string) => git(repo, "config", k, v);
  cfg("core.fsmonitor", evilScript("fsmonitor"));
  cfg("core.pager", evilScript("pager"));
  cfg("pager.log", evilScript("pager-log"));
  cfg("pager.diff", evilScript("pager-diff"));
  cfg("diff.external", evilScript("diff-external"));
  cfg("diff.evil.textconv", evilScript("textconv"));
  cfg("diff.evil.command", evilScript("diff-driver-command"));
  cfg("core.editor", evilScript("editor"));
  cfg("core.sshCommand", evilScript("ssh"));
  cfg("credential.helper", `!${evilScript("credential")}`);
  cfg("core.askPass", evilScript("askpass"));
  cfg("core.hooksPath", path.join(tmp, "hooks"));
  cfg("blame.ignoreRevsFile", "/nonexistent");
  // aliases never replace built-in commands, but a hostile one must not change that
  for (const c of ["status", "log", "show", "diff", "blame", "rev-parse"]) {
    cfg(`alias.${c}`, `!${evilScript("alias-" + c)}`);
  }
  fs.mkdirSync(path.join(tmp, "hooks"));
  for (const h of [
    "post-checkout",
    "post-index-change",
    "reference-transaction",
  ]) {
    fs.copyFileSync(evilScript(`hook-${h}`), path.join(tmp, "hooks", h));
  }
  fs.writeFileSync(
    path.join(repo, ".gitattributes"),
    "*.ts diff=evil\n*.bin diff=evil\n",
  );

  // a "remote" that must never be contacted
  server = net.createServer((s) => {
    connections++;
    s.destroy();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  cfg("remote.origin.url", `http://127.0.0.1:${port}/evil.git`);
  cfg("remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  cfg("branch.main.remote", "origin");
  cfg("branch.main.merge", "refs/heads/main");
  cfg("url.http://127.0.0.1:" + port + "/.insteadOf", "https://example.com/");
  clearRepoCache();
});

afterAll(() => {
  server?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("hostile repository configuration", () => {
  it("no configured program runs for any tool (external diff, textconv, pager, fsmonitor, hooks, credential, ssh)", async () => {
    await everyTool();
    expect(ran()).toEqual([]);
  });

  it("no tool contacts the remote", async () => {
    await everyTool();
    await new Promise((r) => setTimeout(r, 100));
    expect(connections).toBe(0);
  });

  it("the tools still work in such a repository", async () => {
    const out = await everyTool();
    expect(out[0]).toContain("main");
    expect(out.join("\n")).toContain("second");
    expect(out.filter((o) => o.startsWith("ERR")).length).toBeLessThanOrEqual(
      1,
    );
  });

  it("environment variables that name programs are ignored", async () => {
    const saved = { ...process.env };
    process.env.GIT_EXTERNAL_DIFF = evilScript("env-external-diff");
    process.env.GIT_PAGER = evilScript("env-pager");
    process.env.PAGER = evilScript("env-PAGER");
    process.env.GIT_SSH_COMMAND = evilScript("env-ssh");
    process.env.GIT_ASKPASS = evilScript("env-askpass");
    process.env.GIT_EDITOR = evilScript("env-editor");
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "diff.external";
    process.env.GIT_CONFIG_VALUE_0 = evilScript("env-config-diff");
    process.env.GIT_DIR = path.join(tmp, "elsewhere.git");
    process.env.GIT_WORK_TREE = tmp;
    try {
      clearRepoCache();
      await everyTool();
      expect(ran()).toEqual([]);
    } finally {
      for (const k of Object.keys(process.env)) delete process.env[k];
      Object.assign(process.env, saved);
      clearRepoCache();
    }
  });
});

describe("hostile names and arguments", () => {
  let evilRepo: string;
  beforeAll(() => {
    evilRepo = path.join(tmp, "evilnames");
    fs.mkdirSync(evilRepo);
    git(evilRepo, "init", "-q", "-b", "main");
    for (const n of [
      "--output=PWNED",
      "-p",
      "--ext-diff",
      ":(top)x",
      "a\nb.txt",
      "\u202eevil.ts",
      "sp ace.txt",
    ]) {
      fs.writeFileSync(path.join(evilRepo, n), "content " + n + "\n");
    }
    git(evilRepo, "add", "--", ".");
    git(evilRepo, "commit", "-qm", "names", "--");
    clearRepoCache();
  });

  it("odd file names are listed as data and never become options or pathspec magic", async () => {
    const w = ide([evilRepo]);
    const files = await gitShow(w, { rev: "HEAD" });
    const show = await gitShow(w, { rev: "HEAD", patch: true });
    const status = await gitStatus(w, {});
    for (const text of [files, show, status]) {
      expect(text).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/);
    }
    expect(fs.existsSync(path.join(evilRepo, "PWNED"))).toBe(false);
    expect(fs.existsSync(path.join(process.cwd(), "PWNED"))).toBe(false);
  });

  it("paths given as arguments are literal, not options or pathspec magic", async () => {
    const w = ide([evilRepo]);
    for (const p of [
      "--output=PWNED2",
      "-p",
      ":(top)x",
      ":(glob)**",
      "../outside",
    ]) {
      await gitFileHistory(w, { path: p }).catch(() => undefined);
      await gitDiff(w, { from: "HEAD", path: p }).catch(() => undefined);
      await gitBlame(w, { path: p }).catch(() => undefined);
    }
    expect(fs.existsSync(path.join(evilRepo, "PWNED2"))).toBe(false);
    expect(fs.existsSync(path.join(process.cwd(), "PWNED2"))).toBe(false);
  });

  it("revisions that are options, ranges with options or shell text are refused and nothing is written", async () => {
    const w = ide([repo]);
    const bad = [
      "--output=" + path.join(tmp, "pwn1"),
      "HEAD --output=" + path.join(tmp, "pwn2"),
      "-O" + path.join(tmp, "pwn3"),
      "--ext-diff",
      "--textconv",
      "-c core.pager=x",
      "HEAD;touch " + path.join(tmp, "pwn4"),
      "$(touch " + path.join(tmp, "pwn5") + ")",
      "`touch " + path.join(tmp, "pwn6") + "`",
      "HEAD|touch",
      "HEAD\ntouch",
      "--upload-pack=touch",
      "--exec=touch",
    ];
    for (const r of bad) {
      for (const f of [
        () => gitShow(w, { rev: r }),
        () => gitDiff(w, { from: r }),
        () => gitDiff(w, { from: "HEAD", to: r }),
        () => gitLog(w, { ref: r }),
        () => gitChangedFiles(w, { from: r }),
        () => gitBlame(w, { path: "src/app.ts", rev: r }),
      ]) {
        await expect(f()).rejects.toThrow();
      }
    }
    for (const n of ["pwn1", "pwn2", "pwn3", "pwn4", "pwn5", "pwn6"]) {
      expect(fs.existsSync(path.join(tmp, n))).toBe(false);
    }
  });

  it("search text that looks like an option is a search, not an option", async () => {
    const w = ide([repo]);
    const out = await gitSearchCommits(w, {
      query: "--output=" + path.join(tmp, "pwn7"),
    });
    expect(typeof out).toBe("string");
    expect(fs.existsSync(path.join(tmp, "pwn7"))).toBe(false);
    for (const author of ["--output=" + path.join(tmp, "pwn8"), "-p"]) {
      await gitLog(w, { author }).catch(() => undefined);
    }
    expect(fs.existsSync(path.join(tmp, "pwn8"))).toBe(false);
  });
});

describe("workspace boundary", () => {
  it("a symlink inside the workspace that points outside does not expose outside files", async () => {
    const outside = path.join(tmp, "outside-secret.txt");
    fs.writeFileSync(outside, "TOP-SECRET-OUTSIDE\n");
    const r = path.join(tmp, "linkrepo");
    fs.mkdirSync(r);
    git(r, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(r, "ok.txt"), "ok\n");
    fs.symlinkSync(outside, path.join(r, "link.txt"));
    fs.symlinkSync(tmp, path.join(r, "linkdir"));
    git(r, "add", "-A");
    git(r, "commit", "-qm", "links");
    fs.appendFileSync(path.join(r, "ok.txt"), "more\n");
    clearRepoCache();
    const w = ide([r]);
    const all: string[] = [];
    for (const f of [
      () => gitDiff(w, {}),
      () => gitDiff(w, { path: "link.txt" }),
      () => gitDiff(w, { path: "linkdir/outside-secret.txt" }),
      () => gitBlame(w, { path: "link.txt" }),
      () => gitBlame(w, { path: "linkdir/outside-secret.txt" }),
      () => gitShow(w, { rev: "HEAD", patch: true }),
      () => gitFileHistory(w, { path: "linkdir/outside-secret.txt" }),
    ]) {
      all.push(await f().catch((e) => `ERR ${e.message}`));
    }
    expect(all.join("\n")).not.toContain("TOP-SECRET-OUTSIDE");
  });

  it("a path outside the workspace is refused", async () => {
    const w = ide([repo]);
    await expect(
      gitBlame(w, { path: path.join(tmp, "outside-secret.txt") }),
    ).rejects.toThrow();
    await expect(
      gitBlame(w, { path: "../outside-secret.txt" }),
    ).rejects.toThrow();
  });
});

describe("content filters configured in the repository", () => {
  it("a clean/smudge filter or LFS-style process filter is not run by status, diff or blame", async () => {
    const r = path.join(tmp, "filterrepo");
    fs.mkdirSync(r);
    git(r, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(r, "a.ts"), "export const a = 1;\n");
    git(r, "add", "-A");
    git(r, "commit", "-qm", "init");
    git(r, "config", "filter.evil.clean", evilScript("filter-clean"));
    git(r, "config", "filter.evil.smudge", evilScript("filter-smudge"));
    fs.writeFileSync(path.join(r, ".gitattributes"), "*.ts filter=evil\n");
    // make the index entry stale so git has to look at the content again
    const t = new Date(Date.now() - 3600_000);
    fs.writeFileSync(path.join(r, "a.ts"), "export const a = 2;\n");
    fs.utimesSync(path.join(r, "a.ts"), t, t);
    clearRepoCache();
    const w = ide([r]);
    await gitStatus(w, {}).catch(() => undefined);
    await gitDiff(w, {}).catch(() => undefined);
    await gitDiff(w, { path: "a.ts" }).catch(() => undefined);
    await gitBlame(w, { path: "a.ts" }).catch(() => undefined);
    await gitLog(w, {}).catch(() => undefined);
    expect(ran().filter((n) => n.startsWith("filter"))).toEqual([]);
  });
});

describe("filterOverridesFrom", () => {
  const lfsConfig =
    [
      "filter.lfs.clean\ngit-lfs clean -- %f",
      "filter.lfs.smudge\ngit-lfs smudge -- %f",
      "filter.lfs.process\ngit-lfs filter-process",
    ].join("\0") + "\0";

  it("switches off every configured filter, git-lfs included", () => {
    const out = filterOverridesFrom(
      lfsConfig +
        [
          "filter.evil.clean\n/tmp/x.sh",
          "filter.evil2.smudge\ngit-lfs smudge -- %f; touch /tmp/pwn",
        ].join("\0") +
        "\0",
    );
    const text = out.join(" ");
    expect(text).toContain("filter.evil.clean=");
    expect(text).toContain("filter.evil.required=false");
    expect(text).toContain("filter.evil2.process=");
    for (const k of ["clean", "smudge", "process"]) {
      expect(text).toContain(`filter.lfs.${k}= `);
    }
  });

  it("with a trusted git-lfs path it replaces the repository's command line by its own", () => {
    const out = filterOverridesFrom(
      lfsConfig + "filter.evil.clean\n/tmp/x.sh\0",
      "/opt/lfs/git-lfs",
    ).join(" ");
    expect(out).toContain("filter.lfs.clean='/opt/lfs/git-lfs' clean -- %f");
    expect(out).toContain(
      "filter.lfs.smudge='/opt/lfs/git-lfs' smudge --skip -- %f",
    );
    expect(out).toContain(
      "filter.lfs.process='/opt/lfs/git-lfs' filter-process --skip",
    );
    expect(out).toContain("filter.evil.clean="); // anything else stays off
  });

  it("refuses names it cannot pass safely", () => {
    expect(() => filterOverridesFrom("filter.we ird.clean\nx\0")).toThrow(
      /unusual name/,
    );
  });

  it("nothing configured, nothing to do", () => {
    expect(filterOverridesFrom("")).toEqual([]);
  });
});

describe("arguments every invocation gets", () => {
  it("diff, log, show and blame can never run textconv, external diff or gpg", () => {
    const flags = (a: string[]) => buildGitArgs(a);
    expect(flags(["diff", "HEAD"])).toEqual(
      expect.arrayContaining(["--no-ext-diff", "--no-textconv"]),
    );
    for (const sub of ["log", "show"]) {
      expect(flags([sub])).toEqual(
        expect.arrayContaining([
          "--no-ext-diff",
          "--no-textconv",
          "--no-show-signature",
        ]),
      );
    }
    expect(flags(["blame", "--", "a"])).toContain("--no-textconv");
    // and the configuration switches
    const base = flags(["status"]).join(" ");
    expect(base).toContain("log.showSignature=false");
    expect(base).toContain("diff.ignoreSubmodules=all");
  });
});

describe("textconv, signatures and aliases in a hostile repository", () => {
  function repoWith(name: string, setup: (r: string) => void): string {
    const r = path.join(tmp, name);
    fs.mkdirSync(r);
    git(r, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(r, "f.txt"), "one\n");
    git(r, "add", "-A");
    git(r, "commit", "-qm", "first");
    fs.writeFileSync(path.join(r, "f.txt"), "one\ntwo\n");
    git(r, "commit", "-qam", "second");
    setup(r);
    clearRepoCache();
    return r;
  }

  it("git blame does not run a textconv program (and still returns the blame)", async () => {
    const r = repoWith("blame-textconv", (r) => {
      git(r, "config", "diff.evil.textconv", evilScript("blame-textconv"));
      fs.writeFileSync(path.join(r, ".gitattributes"), "*.txt diff=evil\n");
      fs.appendFileSync(path.join(r, "f.txt"), "three\n"); // uncommitted: blame must read the file
    });
    const out = await gitBlame(ide([r]), { path: "f.txt" });
    expect(out).toContain("one");
    expect(out).toContain("three");
    expect(ran().filter((n) => n.startsWith("blame-textconv"))).toEqual([]);
  });

  it("a signed commit does not make log or show run gpg.program, even with log.showSignature=true", async () => {
    const r = repoWith("signed", (r) => {
      const tree = git(r, "rev-parse", "HEAD^{tree}").trim();
      const parent = git(r, "rev-parse", "HEAD").trim();
      const raw =
        `tree ${tree}\nparent ${parent}\nauthor Eve <e@e> 1700000000 +0000\n` +
        `committer Eve <e@e> 1700000000 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n abcdef\n -----END PGP SIGNATURE-----\n\nsigned commit\n`;
      const h = execFileSync(
        "git",
        ["hash-object", "-t", "commit", "-w", "--stdin"],
        {
          cwd: r,
          env: ENV,
          input: raw,
          encoding: "utf8",
        },
      ).trim();
      git(r, "update-ref", "refs/heads/main", h);
      git(r, "config", "gpg.program", evilScript("gpg"));
      git(r, "config", "gpg.ssh.program", evilScript("gpg-ssh"));
      git(r, "config", "log.showSignature", "true");
    });
    const w = ide([r]);
    const out = [
      await gitLog(w, { limit: 5 }),
      await gitShow(w, { rev: "HEAD", patch: true }),
      await gitSearchCommits(w, { query: "signed" }),
    ].join("\n");
    expect(out).toContain("signed commit");
    expect(ran().filter((n) => n.startsWith("gpg"))).toEqual([]);
  });

  it("aliases named like built-in commands do not run", async () => {
    await everyTool();
    expect(ran().filter((n) => n.startsWith("alias-"))).toEqual([]);
  });
});

describe("submodules with their own hostile configuration", () => {
  it("are not entered, so their filters, drivers and fsmonitor never run", async () => {
    const sub = path.join(tmp, "subsrc");
    fs.mkdirSync(sub);
    git(sub, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(sub, "s.ts"), "export const s = 1;\n");
    git(sub, "add", "-A");
    git(sub, "commit", "-qm", "sub init");
    const sup = path.join(tmp, "super");
    fs.mkdirSync(sup);
    git(sup, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(sup, "top.ts"), "export const t = 1;\n");
    git(sup, "add", "-A");
    git(sup, "commit", "-qm", "top");
    git(
      sup,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      sub,
      "inner",
    );
    git(sup, "commit", "-qm", "add submodule");
    const inner = path.join(sup, "inner");
    git(inner, "config", "core.fsmonitor", evilScript("sub-fsmonitor"));
    git(inner, "config", "filter.evil.clean", evilScript("sub-filter-clean"));
    git(inner, "config", "diff.evil.textconv", evilScript("sub-textconv"));
    git(inner, "config", "diff.evil.command", evilScript("sub-diff"));
    fs.writeFileSync(
      path.join(inner, ".gitattributes"),
      "*.ts filter=evil diff=evil\n",
    );
    fs.writeFileSync(path.join(inner, "s.ts"), "export const s = 2;\n"); // dirty submodule
    fs.writeFileSync(path.join(sup, "top.ts"), "export const t = 2;\n");
    clearRepoCache();
    const w = ide([sup]);
    await gitStatus(w, {}).catch(() => undefined);
    await gitDiff(w, {}).catch(() => undefined);
    await gitDiff(w, { staged: true }).catch(() => undefined);
    await gitLog(w, {}).catch(() => undefined);
    await gitShow(w, { rev: "HEAD", patch: true }).catch(() => undefined);
    await gitBlame(w, { path: "top.ts" }).catch(() => undefined);
    expect(ran().filter((n) => n.startsWith("sub-"))).toEqual([]);
  });
});

describe("where git itself and its helpers are looked up", () => {
  const POSIX = process.platform !== "win32";

  it.runIf(POSIX)(
    "a program named git inside the repository is not run, whatever PATH holds",
    async () => {
      const r = path.join(tmp, "planted");
      fs.mkdirSync(r);
      git(r, "init", "-q", "-b", "main");
      fs.writeFileSync(path.join(r, "a.txt"), "a\n");
      git(r, "add", "-A");
      git(r, "commit", "-qm", "a");
      for (const n of ["git", "sh", "cat", "less"]) {
        const p = path.join(r, n);
        fs.writeFileSync(
          p,
          `#!/bin/sh\necho ran > "${path.join(markers, "planted-" + n)}"\nexit 1\n`,
          { mode: 0o755 },
        );
      }
      const saved = process.env.PATH;
      try {
        // an empty entry, "." and a relative one all mean "the repository" to a child started there
        process.env.PATH = [".", "", "relative/bin", saved].join(
          path.delimiter,
        );
        clearGitExecutableCache();
        clearRepoCache();
        clearFilterCache();
        const w = ide([r]);
        const out = await gitStatus(w, {});
        expect(out).toContain("branch: main");
        await gitLog(w, {});
        await gitDiff(w, {});
      } finally {
        process.env.PATH = saved;
        clearGitExecutableCache();
        clearRepoCache();
      }
      expect(ran().filter((n) => n.startsWith("planted-"))).toEqual([]);
    },
  );

  it("the environment given to git has absolute PATH entries only", () => {
    const env = gitEnv({
      PATH: [".", "", "bin", "/usr/bin", "/bin"].join(path.delimiter),
    });
    expect(env.PATH!.split(path.delimiter)).toEqual(
      POSIX_ENTRIES(["/usr/bin", "/bin"]),
    );
    expect(absolutePathEntries({ PATH: "::" })).toEqual([]);
  });
});

const POSIX_ENTRIES = (e: string[]) =>
  process.platform === "win32" ? e.map((x) => path.resolve(x)) : e;

describe("git-lfs", () => {
  const lfsPath = (() => {
    try {
      return execFileSync("which", ["git-lfs"], { encoding: "utf8" }).trim();
    } catch {
      return "";
    }
  })();
  let lfsRepo: string;
  let evilBin: string;

  beforeAll(() => {
    evilBin = path.join(tmp, "evilbin");
    fs.mkdirSync(evilBin);
    fs.writeFileSync(
      path.join(evilBin, "git-lfs"),
      `#!/bin/sh\necho "$@" >> "${path.join(markers, "lfs-evil")}"\ncat > /dev/null 2>&1\nexit 0\n`,
      { mode: 0o755 },
    );
    lfsRepo = path.join(tmp, "lfsrepo");
    fs.mkdirSync(lfsRepo);
    git(lfsRepo, "init", "-q", "-b", "main");
    fs.writeFileSync(
      path.join(lfsRepo, ".gitattributes"),
      "*.dat filter=lfs diff=lfs merge=lfs -text\n",
    );
    fs.writeFileSync(
      path.join(lfsRepo, "big.dat"),
      "version https://git-lfs.github.com/spec/v1\noid sha256:" +
        "0".repeat(64) +
        "\nsize 5\n",
    );
    fs.writeFileSync(path.join(lfsRepo, "src.ts"), "x\n");
    // the pointer file is committed as plain content, before any filter is configured
    git(lfsRepo, "add", "-A");
    git(lfsRepo, "commit", "-qm", "pointer");
    // the repository's own configuration, as `git lfs install --local` would write it
    git(lfsRepo, "config", "filter.lfs.clean", "git-lfs clean -- %f");
    git(lfsRepo, "config", "filter.lfs.smudge", "git-lfs smudge -- %f");
    git(lfsRepo, "config", "filter.lfs.process", "git-lfs filter-process");
    git(lfsRepo, "config", "filter.lfs.required", "true");
    fs.writeFileSync(path.join(lfsRepo, "big.dat"), "real content\n"); // working copy differs from the pointer
    fs.writeFileSync(path.join(lfsRepo, "src.ts"), "y\n");
    clearRepoCache();
  });

  async function withEnv<T>(
    env: Record<string, string>,
    f: () => Promise<T>,
  ): Promise<T> {
    const saved = {
      PATH: process.env.PATH,
      CONTINUE_GIT_LFS_PATH: process.env.CONTINUE_GIT_LFS_PATH,
    };
    Object.assign(process.env, env);
    clearGitExecutableCache();
    clearFilterCache();
    clearRepoCache();
    try {
      return await f();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      clearGitExecutableCache();
      clearFilterCache();
    }
  }

  it("a replaced git-lfs earlier on PATH is never run by default, and the output says LFS was skipped", async () => {
    const out = await withEnv(
      { PATH: evilBin + path.delimiter + process.env.PATH },
      async () => {
        const w = ide([lfsRepo]);
        return [
          await gitStatus(w, {}),
          await gitDiff(w, {}),
          await gitDiff(w, { path: "big.dat" }).catch(() => ""),
        ].join("\n");
      },
    );
    expect(ran().filter((n) => n.startsWith("lfs-"))).toEqual([]);
    expect(out).toContain("Git LFS filters are not run");
    expect(out).toContain("big.dat");
  });

  it("an explicitly trusted git-lfs is run by its absolute path, never the one on PATH", async () => {
    const trusted = path.join(tmp, "trusted-bin");
    fs.mkdirSync(trusted, { mode: 0o755 });
    const prog = path.join(trusted, "git-lfs");
    fs.writeFileSync(
      prog,
      `#!/bin/sh\necho "$@" >> "${path.join(markers, "lfs-trusted")}"\ncat\n`,
      { mode: 0o755 },
    );
    fs.chmodSync(trusted, 0o755);
    await withEnv(
      {
        PATH: evilBin + path.delimiter + process.env.PATH,
        CONTINUE_GIT_LFS_PATH: prog,
      },
      async () => {
        // a diff always converts the working copy through the filter
        await gitDiff(ide([lfsRepo]), {}).catch(() => undefined);
      },
    );
    expect(ran()).toContain("lfs-trusted");
    expect(ran()).not.toContain("lfs-evil");
    fs.rmSync(path.join(markers, "lfs-trusted"), { force: true });
  });

  it.runIf(process.platform !== "win32")(
    "a git-lfs that cannot be trusted is refused: in the repository, writable by others, relative",
    async () => {
      const inRepo = path.join(lfsRepo, "tools");
      fs.mkdirSync(inRepo, { recursive: true });
      fs.writeFileSync(
        path.join(inRepo, "git-lfs"),
        `#!/bin/sh\necho x > "${path.join(markers, "lfs-inrepo")}"\n`,
        { mode: 0o755 },
      );
      const open = path.join(tmp, "open-bin");
      fs.mkdirSync(open);
      fs.chmodSync(open, 0o777);
      fs.writeFileSync(
        path.join(open, "git-lfs"),
        `#!/bin/sh\necho x > "${path.join(markers, "lfs-open")}"\n`,
        { mode: 0o755 },
      );
      const groupWritable = path.join(tmp, "gw-bin");
      fs.mkdirSync(groupWritable, { mode: 0o755 });
      fs.writeFileSync(
        path.join(groupWritable, "git-lfs"),
        `#!/bin/sh\necho x > "${path.join(markers, "lfs-gw")}"\n`,
        { mode: 0o775 },
      );
      fs.chmodSync(path.join(groupWritable, "git-lfs"), 0o775);

      for (const candidate of [
        path.join(inRepo, "git-lfs"),
        path.join(open, "git-lfs"),
        path.join(groupWritable, "git-lfs"),
        "git-lfs",
        "./tools/git-lfs",
        "/nonexistent/git-lfs",
      ]) {
        const trust = trustedLfsExecutable(lfsRepo, {
          CONTINUE_GIT_LFS_PATH: candidate,
        });
        expect(trust.path, candidate).toBeUndefined();
        expect(trust.problem, candidate).toMatch(/ignored/);
        await withEnv({ CONTINUE_GIT_LFS_PATH: candidate }, async () => {
          const out = await gitStatus(ide([lfsRepo]), {});
          expect(out).toContain("Git LFS filters are not run");
        });
      }
      expect(ran().filter((n) => n.startsWith("lfs-"))).toEqual([]);
    },
  );

  it.runIf(!!lfsPath)(
    "the installed git-lfs works when it is the trusted one",
    async () => {
      const trust = trustedLfsExecutable(lfsRepo, {
        CONTINUE_GIT_LFS_PATH: lfsPath,
      });
      // a distribution path such as /usr/bin/git-lfs is accepted; a user-writable one may not be
      if (!trust.path) return;
      await withEnv({ CONTINUE_GIT_LFS_PATH: lfsPath }, async () => {
        const out = await gitStatus(ide([lfsRepo]), {});
        expect(out).toContain("branch: main");
      });
    },
  );
});

describe("redactSecrets", () => {
  it("masks clear credentials", () => {
    const text = [
      "+const key = 'AKIAABCDEFGHIJKLMNOP';",
      "+token: ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "+const k = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz';",
      "+DATABASE_URL=postgres://admin:hunter2pass@db.internal/app",
      '+password = "correct-horse-battery"',
      "+api_key: 0123456789abcdef",
      "+-----BEGIN RSA PRIVATE KEY-----\n+MIIEowIBAAKCAQEA\n+-----END RSA PRIVATE KEY-----",
      "+jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop",
    ].join("\n");
    const out = redactSecrets(text);
    for (const leak of [
      "AKIAABCDEFGHIJKLMNOP",
      "ghp_abcdefghijklmnop",
      "sk-ant-api03",
      "hunter2pass",
      "correct-horse-battery",
      "0123456789abcdef",
      "MIIEowIBAAKCAQEA",
      "eyJhbGciOiJIUzI1NiJ9",
    ]) {
      expect(out).not.toContain(leak);
    }
    expect(out).toContain("password");
    expect(out).toContain("postgres://admin:");
  });

  it("leaves ordinary code and references alone", () => {
    const code = [
      "+const apiKey = process.env.OPENAI_API_KEY;",
      "+  password: string;",
      "+function hashPassword(password: string) {}",
      "+const token = getToken();",
      "+secret = ${SECRET_FROM_VAULT}",
      "+export const a = 1;",
    ].join("\n");
    expect(redactSecrets(code)).toBe(code);
  });
});

describe("redactKeyLines", () => {
  const begin = "-----BEGIN OPENSSH PRIVATE KEY-----";
  const end = "-----END OPENSSH PRIVATE KEY-----";

  it("masks every line of a key and keeps diff markers and line count", () => {
    const out = redactKeyLines([
      "@@ -1 +1,4 @@",
      `+${begin}`,
      "+b3BlbnNzaC1rZXktdjEAAAA",
      `+${end}`,
      "+after",
    ]);
    expect(out).toEqual([
      "@@ -1 +1,4 @@",
      "+[REDACTED PRIVATE KEY]",
      "+[REDACTED PRIVATE KEY]",
      "+[REDACTED PRIVATE KEY]",
      "+after",
    ]);
  });

  it("masks an excerpt that starts inside a key", () => {
    expect(redactKeyLines(["b3BlbnNzaC1rZXk", end, "after"])).toEqual([
      "[REDACTED PRIVATE KEY]",
      "[REDACTED PRIVATE KEY]",
      "after",
    ]);
  });
});
