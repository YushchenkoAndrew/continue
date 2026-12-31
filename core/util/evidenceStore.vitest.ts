import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { IDE } from "..";
import { clearRepoCache } from "../git/gitCore";
import { testResultOf } from "../tools/verification/testResult";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kept-")));
vi.mock("./paths", async (original) => ({
  ...(await original<object>()),
  getTasksFolderPath: () => path.join(tmp, "tasks"),
}));

import {
  checkResults,
  dropResults,
  keepResults,
  KeptResult,
  loadResult,
} from "./evidenceStore";
import { createLedger } from "./taskLedger";
import { saveTask, unfinishedTasks } from "./taskStore";
import { setWorkspaceWatched, workspaceChanged } from "./workspaceVersion";

const repo = path.join(tmp, "shop");
const ide = {
  getWorkspaceDirs: async () => [pathToFileURL(repo).toString()],
  fileExists: async () => true,
} as unknown as IDE;
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@x", ...args], {
    cwd: repo,
    encoding: "utf8",
  });
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), text);
};
const store = path.join(tmp, "tasks", "w1", "t1.evidence");
const result = (
  ref: string,
  tool: string,
  args: Record<string, unknown>,
  content: string,
  more: Partial<KeptResult> = {},
): KeptResult => ({
  ref,
  tool,
  args,
  items: [{ name: tool, description: "", content }],
  summary: `${tool} ${ref}`,
  at: Date.now() + 5,
  ...more,
});
const keep = (...r: KeptResult[]) => keepResults(ide, "w1", "t1", r);
const standing = async () =>
  Object.fromEntries(
    (await checkResults(ide, "w1", "t1")).map((k) => [k.ref, k.standing]),
  );

beforeEach(() => {
  fs.rmSync(path.join(tmp, "tasks"), { recursive: true, force: true });
  fs.rmSync(repo, { recursive: true, force: true });
  write("src/a.ts", "export const total = 1;\n");
  write("src/b.ts", "import { total } from './a';\n");
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "feat: one");
  clearRepoCache();
  setWorkspaceWatched(true);
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("what is kept", () => {
  it("a search can be had back after a restart, with what is known of it", async () => {
    await keep(
      result(
        "E1",
        "grep_search",
        { query: "total" },
        "./src/a.ts\n1:export const total = 1;",
      ),
    );
    // the process is gone; its counter of changes says nothing any more
    workspaceChanged();
    const back = await loadResult(ide, "w1", "t1", "E1");
    expect(back?.items[0].content).toContain("export const total");
    expect(back?.standing).toBe("its-files");
    expect(fs.statSync(store).mode & 0o777).toBe(0o600);
    expect(await loadResult(ide, "w1", "t2", "E1")).toBeUndefined();
    expect(await loadResult(ide, "w2", "t1", "E1")).toBeUndefined();
  });

  it("no text of files, no output of commands, custom tools or the web", async () => {
    const { kept } = await keep(
      result(
        "E1",
        "read_file",
        { filepath: "src/a.ts" },
        "1| export const total = 1;",
      ),
      result(
        "E2",
        "read_symbol",
        { filepath: "src/a.ts", symbol: "total" },
        "x",
      ),
      result("E3", "run_terminal_command", { command: "env" }, "HOME=/root"),
      result("E4", "run_checks", {}, "src/a.ts(1,1): error"),
      result("E5", "web_search", { query: "x" }, "x"),
      result("E6", "my_tool", {}, "x"),
      result("E7", "run_read_script", { code: "x" }, "x"),
    );
    expect(kept).toEqual([]);
    expect(fs.existsSync(store)).toBe(false);
  });

  it("secrets are replaced, and what names a file for them is left out", async () => {
    const secret = "sk-" + "a1B2".repeat(8);
    const { kept } = await keep(
      result(
        "E1",
        "grep_search",
        { query: "key" },
        `./src/a.ts\n1:const k = "${secret}";`,
      ),
      result(
        "E2",
        "grep_search",
        { query: "key" + 1 },
        `./.env\n1:DB=postgres`,
      ),
      result("E3", "grep_search", { query: secret }, "./src/a.ts\n1:x"),
      result("E4", "git_diff", { path: "certs/server.pem" }, "diff"),
    );
    expect(kept).toEqual(["E1"]);
    const raw = fs.readFileSync(store, "utf8");
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain("postgres");
    expect(raw).toContain("[redacted]");
  });

  it("of a test run its failures, not what it printed", async () => {
    const testResult = testResultOf({
      command: "npx jest src/a.spec.ts",
      cwd: repo,
      runner: "jest",
      exitCode: 1,
      signal: null,
      startedAt: 0,
      finishedAt: 10,
      stdout:
        "PASSWORD_HASH_OF_BOB printed by the code\nFAIL src/a.spec.ts\n  ● totals › adds\n\n    Expected 2, got 1\n\nTest Suites: 1 failed, 1 total\nTests:       1 failed, 2 passed, 3 total\nTime:        1.2 s\n",
      stderr: "",
    });
    const run = result("E1", "run_tests", { files: ["src/a.ts"] }, "raw", {
      files: ["src/b.ts"],
    });
    run.items[0].testResult = testResult;
    await keep(run);
    const back = await loadResult(ide, "w1", "t1", "E1");
    expect(back?.items[0].content).toMatch(/failed 1/);
    expect(fs.readFileSync(store, "utf8")).not.toContain("BOB");
    // of the file under test as well as of the one that was changed for it
    write("src/b.ts", "// other\n");
    expect(await standing()).toEqual({ E1: "changed" });
  });
});

describe("what became of it", () => {
  it("a changed file takes only what depends on it", async () => {
    await keep(
      result("E1", "file_outline", { filepath: "src/a.ts" }, "1-1 const total"),
      result("E2", "file_outline", { filepath: "src/b.ts" }, "1-1 import"),
      result(
        "E3",
        "grep_search",
        { query: "total" },
        "./src/a.ts\n1:x\n\n./src/b.ts\n1:y",
      ),
      result(
        "E4",
        "grep_search",
        { query: "nothing" },
        "The search returned no results.",
      ),
      result("E5", "git_log", { limit: 5 }, "abc feat: one src/a.ts"),
    );
    expect(await standing()).toEqual({
      E1: "same",
      E2: "same",
      E3: "its-files",
      E4: "unknown",
      E5: "same",
    });
    write("src/a.ts", "export const total = 2;\n");
    expect(await standing()).toEqual({
      E1: "changed",
      E2: "same",
      E3: "changed",
      E4: "unknown",
      E5: "same",
    });
    expect((await loadResult(ide, "w1", "t1", "E3"))?.changed).toEqual([
      "src/a.ts",
    ]);
    // the same content again is the same file
    write("src/a.ts", "export const total = 1;\n");
    expect((await standing()).E1).toBe("same");
    fs.rmSync(path.join(repo, "src/b.ts"));
    expect((await standing()).E2).toBe("changed");
  });

  it("a new commit takes the history, not a commit that was shown", async () => {
    const hash = git("rev-parse", "HEAD").trim();
    await keep(
      result("E1", "git_log", { limit: 5 }, "x"),
      result("E2", "git_show", { rev: hash }, `commit ${hash}\nfeat: one`),
      result("E3", "git_status", {}, "clean"),
    );
    expect(await standing()).toEqual({
      E1: "same",
      E2: "same",
      E3: "its-files",
    });
    expect(
      (await loadResult(ide, "w1", "t1", "E2"))?.items[0].content,
    ).toContain(`commit ${hash.slice(0, 12)}`);
    write("src/c.ts", "1");
    git("add", "-A");
    git("commit", "-qm", "feat: two");
    expect(await standing()).toEqual({
      E1: "changed",
      E2: "same",
      E3: "changed",
    });
  });

  it("a file that changed between the search and the store is not taken for unchanged", async () => {
    const r = result("E1", "file_outline", { filepath: "src/a.ts" }, "x", {
      at: Date.now() - 60_000,
    });
    await keep(r);
    expect(await standing()).toEqual({ E1: "changed" });
  });
});

describe("the file it is in", () => {
  it("has limits, and the latest answer takes the place of the earlier one", async () => {
    await keep(result("E1", "file_outline", { filepath: "src/a.ts" }, "old"));
    await keep(result("E2", "file_outline", { filepath: "src/a.ts" }, "new"));
    expect(Object.keys(await standing())).toEqual(["E2"]);
    expect(
      (await keep(result("E3", "project_map", {}, "x".repeat(30_000)))).kept,
    ).toEqual([]);
    for (let i = 10; i < 80; i++)
      await keep(
        result(`E${i}`, "grep_search", { query: `q${i}` }, "y ".repeat(4500)),
      );
    const all = Object.keys(await standing());
    expect(all.length).toBeLessThanOrEqual(35);
    expect(all.at(-1)).toBe("E79");
  });

  it("damaged, edited, or of another version: nothing is taken from it, and it goes on", async () => {
    const one = result(
      "E1",
      "file_outline",
      { filepath: "src/a.ts" },
      "outline",
    );
    await keep(one);
    const json = JSON.parse(fs.readFileSync(store, "utf8"));
    json.entries[0].content = "edited";
    fs.writeFileSync(store, JSON.stringify(json));
    expect(await standing()).toEqual({});
    fs.writeFileSync(store, "{ not json");
    expect(await standing()).toEqual({});
    expect(fs.existsSync(`${store}.unreadable`)).toBe(true);
    await keep(one);
    expect(await standing()).toEqual({ E1: "same" });
    json.schema = 99;
    fs.writeFileSync(store, JSON.stringify(json));
    expect(await standing()).toEqual({});
    await expect(keepResults(ide, "../x", "t1", [one])).rejects.toThrow();
  });

  it("old results go, and those of tasks that are over", async () => {
    await keep(result("E1", "file_outline", { filepath: "src/a.ts" }, "x"));
    expect(
      await checkResults(ide, "w1", "t1", Date.now() + 15 * 86_400_000),
    ).toEqual([]);
    const t = createLedger({
      id: "t1",
      workspace: "w1",
      sessionId: "s",
      request: "fix it",
      now: Date.now(),
    });
    saveTask(t);
    expect(unfinishedTasks("w1")).toHaveLength(1);
    expect(fs.existsSync(store)).toBe(true);
    saveTask({ ...t, rev: t.rev + 1, status: "abandoned" });
    unfinishedTasks("w1");
    expect(fs.existsSync(store)).toBe(false);
    dropResults("w1", "t1");
  });
});
