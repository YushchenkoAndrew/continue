import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { IDE } from "../..";
import { planCreateFile } from "../implementations/createNewFile";
import { planShellCommand } from "../implementations/runTerminalCommand";
import { packageOf } from "./installFacts";
import { shellSteps } from "./shellWords";

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "facts-")));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
let remoteName = "";
const ide = {
  getWorkspaceDirs: async () => [pathToFileURL(dir).toString()],
  getIdeInfo: async () => ({ remoteName }),
  getCurrentFile: async () => undefined,
  fileExists: async (u: string) => fs.existsSync(new URL(u)),
} as unknown as IDE;
const plan = (command: string) =>
  planShellCommand({ command }, ide) as Promise<any>;
const git = (...a: string[]) =>
  execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@x", ...a], {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
const write = (p: string, text = "x\n") => {
  fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
  fs.writeFileSync(path.join(dir, p), text);
};

beforeEach(() => (remoteName = ""));

describe("Git commands", () => {
  beforeAll(() => {
    git("init", "-q", "-b", "main");
    write("a.ts");
    write("old.ts");
    write("src/b.ts");
    git("add", "-A");
    git("commit", "-q", "-m", "one");
    write("a.ts", "changed\n");
    write("src/b.ts", "changed\n");
    write("src/new.ts");
    fs.rmSync(path.join(dir, "old.ts"));
    git("add", "old.ts");
  });
  const files = async (command: string) =>
    (await plan(command)).shown.git.files?.map((f: any) =>
      f.op ? `${f.path} ${f.op}` : f.path,
    );

  it("a commit names what it will contain", async () => {
    const p = await plan('git commit -m "Add test"');
    expect(p).toMatchObject({
      kind: "git",
      title: "Git operation",
      shown: {
        command: 'git commit -m "Add test"',
        effects: ["Adds a commit to the branch"],
        effectsKnown: false,
        git: {
          actions: ["Create commit"],
          message: "Add test",
          branch: "main",
        },
      },
    });
    expect(await files('git commit -m "x"')).toEqual(["old.ts deleted"]);
    expect(await files('git commit -am "x"')).toEqual([
      "a.ts",
      "old.ts deleted",
      "src/b.ts",
    ]);
    expect(await files('git add src && git commit -m "x"')).toEqual([
      "old.ts deleted",
      "src/b.ts",
      "src/new.ts new",
    ]);
    expect(await files("git add -A\ngit commit -m 'x'")).toHaveLength(4);
    // which files a pattern takes is not guessed
    expect(
      await files('git add "src/*.ts" && git commit -m x'),
    ).toBeUndefined();
  });

  it("asking about it changes nothing", async () => {
    const before = git("status", "--porcelain");
    await plan('git add -A && git commit -m "x" && git push');
    expect(git("status", "--porcelain")).toBe(before);
    expect(git("log", "--oneline").trim().split("\n")).toHaveLength(1);
  });

  it("what cannot be undone is said plainly", async () => {
    const effects = async (c: string) =>
      (await plan(c)).shown.effects.join("; ");
    expect(await effects("git reset --hard")).toContain("Discards all changes");
    expect(await effects("git clean -fd")).toContain("cannot be restored");
    expect(await effects("git push --force origin main")).toContain(
      "overwrite",
    );
    expect(await effects("git push origin +main")).toContain("overwrite");
    expect(await effects("git push origin main")).toContain(
      "where others see them",
    );
    expect(await effects("git checkout -- a.ts")).toContain("Discards");
    expect(await effects("git branch -D x")).toContain(
      "Deletes a local branch",
    );
    expect(await effects("git commit --amend --no-edit")).toContain("Rewrites");
    expect((await plan("git push -f origin main")).shown.git.actions).toEqual([
      "Push to origin (main) by force",
    ]);
    expect((await plan("git switch -c feature/x")).shown.git.actions).toEqual([
      "Create branch feature/x and switch to it",
    ]);
  });

  it("only looking, or Git together with other programs, is an ordinary command", async () => {
    expect((await plan("git status")).kind).toBe("shell");
    expect((await plan("npm test && git commit -m x")).kind).toBe("shell");
    const both = await plan("npm test && git push");
    expect(both.shown.effects.join()).toContain("git push");
    // what the shell puts in is not known, so it is not described
    expect((await plan('git commit -m "$(cat msg)"')).kind).toBe("shell");
  });

  it("another folder: where it is plain, or nothing is said about the repository", async () => {
    write("sub/x.ts");
    expect(
      (await plan("cd sub && git add x.ts && git commit -m x")).shown.git,
    ).toMatchObject({
      branch: "main",
      files: expect.arrayContaining([{ path: "sub/x.ts", op: "new" }]),
    });
    expect((await plan("cd $DIR && git commit -m x")).shown.git).toEqual({
      actions: ["Create commit"],
      message: "x",
      review: true,
    });
    remoteName = "ssh-remote";
    expect((await plan("git commit -m x")).shown.git.branch).toBeUndefined();
  });
});

describe("installations", () => {
  const facts = async (c: string) => {
    const p = await plan(c);
    return {
      kind: p.kind,
      title: p.title,
      ...p.shown.install,
      effects: p.shown.effects?.join("; "),
      scripts: p.shown.scripts,
    };
  };
  beforeAll(() => {
    write(
      "package.json",
      JSON.stringify({
        scripts: { postinstall: "node setup.js", test: "jest" },
      }),
    );
    write("package-lock.json", "{}");
  });

  it("packages, versions, manager and the files that change", async () => {
    expect(await facts("npm install -D jest-extended")).toMatchObject({
      kind: "install",
      title: "Install dependency",
      manager: "npm",
      dev: true,
      packages: [{ name: "jest-extended" }],
      effects: expect.stringMatching(
        /package\.json, package-lock\.json and node_modules.*network.*install scripts/,
      ),
      scripts: undefined,
    });
    expect(
      await facts("pnpm add -w zod@^3 @types/node@20 --filter api"),
    ).toMatchObject({
      title: "Install dependencies",
      packages: [
        { name: "zod", version: "^3" },
        { name: "@types/node", version: "20" },
      ],
    });
    expect((await facts("npm i -g typescript")).effects).toContain(
      "outside of this project",
    );
    expect((await facts("npm i x --ignore-scripts")).effects).not.toContain(
      "install scripts",
    );
    expect(
      await facts("python3 -m pip install 'requests>=2' -r dev.txt"),
    ).toMatchObject({
      manager: "pip",
      packages: [{ name: "requests", version: ">=2" }],
    });
    expect((await facts("cargo add serde")).effects).toContain("Cargo.toml");
  });

  it("everything: the scripts of the project that npm runs with it", async () => {
    expect(await facts("npm install")).toMatchObject({
      title: "Install all dependencies",
      packages: [],
      scripts: [{ name: "postinstall", text: "node setup.js" }],
    });
    expect((await facts("npm ci")).effects).toContain("stay as they are");
  });

  it("other commands of a package manager, and an installation among others, are commands", async () => {
    for (const c of [
      "npm run build",
      "npm install && npm test",
      "yarn build",
      "npm uninstall x",
      "go build ./...",
    ])
      expect((await plan(c)).kind, c).toBe("shell");
  });

  it("a command that starts a script of the project says what is in it", async () => {
    write(
      "package.json",
      JSON.stringify({
        scripts: {
          postinstall: "node setup.js",
          prebuild: "rm -rf dist",
          build: "TOKEN=abcdef123456 nest build",
          lint: "eslint src",
        },
      }),
    );
    const scripts = async (c: string) =>
      (await plan(c)).shown.scripts?.map((s: any) => s.name);
    const build = (await plan("npm run build")).shown;
    expect(build.scripts).toEqual([
      { name: "prebuild", when: "before", text: "rm -rf dist" },
      { name: "build", text: "TOKEN=••• nest build" },
    ]);
    expect(build.effects).toContain("Deletes files (rm)");
    expect(await scripts("yarn lint && npm run build -- --watch")).toEqual([
      "lint",
      "prebuild",
      "build",
    ]);
    // not a script, or not of this folder
    for (const c of ["npm view zod", "npm run nope", "npm run build -w api"])
      expect(await scripts(c), c).toBeUndefined();
  });

  it("versions as they are written", () => {
    expect(packageOf("@a/b")).toEqual({ name: "@a/b" });
    expect(packageOf("@a/b@latest")).toEqual({
      name: "@a/b",
      version: "latest",
    });
    expect(packageOf("a[x]==1.0")).toEqual({ name: "a[x]", version: "==1.0" });
  });
});

describe("a new file", () => {
  it("says where it goes and how long it is, and refuses to take the place of another", async () => {
    expect(
      await planCreateFile({ filepath: "src/h.ts", contents: "a\nb\n" }, ide),
    ).toMatchObject({
      kind: "create",
      shown: { path: "src/h.ts", lines: 2, notes: [] },
    });
    await expect(
      planCreateFile({ filepath: "package.json", contents: "" }, ide),
    ).rejects.toThrow("already exists");
    await expect(
      planCreateFile({ filepath: ".env", contents: "" }, ide),
    ).rejects.toThrow("security");
  });
});

it("a command over several lines is read as several commands", () => {
  const w = (c: string) => shellSteps(c)!.map((s) => s.words.join(" "));
  expect(w("a 1\nb 2 &&\n c 3 \\\n  4")).toEqual(["a 1", "b 2", "c 3 4"]);
  expect(w('git commit -m "one\ntwo"')).toEqual(["git commit -m one\ntwo"]);
});
