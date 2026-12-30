import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { clearRepoCache } from "../git/gitCore";
import { validateEntryText } from "../tools/memory/memoryStore";
import { operationKey } from "./evidence";
import { digestArgs } from "./runtimeState";
import { createLedger, recordOp, TaskLedger } from "./taskLedger";

const tmp = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "taskstore-")),
);
vi.mock("./paths", async (original) => ({
  ...(await original<object>()),
  getTasksFolderPath: () => path.join(tmp, "tasks"),
  getSessionsListPath: () => path.join(tmp, "sessions.json"),
  getSessionRuntimePath: (id: string) => path.join(tmp, `${id}.runtime.json`),
}));

import {
  importSessionTasks,
  loadTask,
  saveTask,
  unfinishedTasks,
  workspaceIdOf,
} from "./taskStore";
import { evidenceVersion, workspaceChanged } from "./workspaceVersion";

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const W = workspaceIdOf(["file:///w/api"]);
const make = (id: string, workspace = W): TaskLedger =>
  createLedger({
    id,
    workspace,
    sessionId: "s1",
    request: `fix thing ${id}`,
    now: Date.now(),
  });
const file = (id: string) => path.join(tmp, "tasks", W, `${id}.json`);

describe("task store", () => {
  it("keeps every task of a workspace separately", () => {
    saveTask(make("one"));
    saveTask(make("two"));
    saveTask(make("else", workspaceIdOf(["file:///w/other"])));
    expect(
      unfinishedTasks(W)
        .map((t) => t.id)
        .sort(),
    ).toEqual(["one", "two"]);
    expect(loadTask(W, "one")?.request).toBe("fix thing one");
    expect(workspaceIdOf(["file:///b", "file:///a/"])).toBe(
      workspaceIdOf(["file:///a", "file:///b"]),
    );
  });

  it("a password in a command or an address does not reach the disk", () => {
    const t = make("secrets");
    const commands = [
      `curl -H "Authorization: Bearer s3cr3t.abc123" http://x`,
      "PGPASSWORD=s3cr3tpw psql",
      "psql postgres://me:s3cr3tpw@db/x",
      "mysql --password s3cr3tpw",
      "API_KEY='s3cr3tpw' npm test",
    ];
    for (const command of commands) {
      recordOp(
        t,
        {
          key: operationKey("run_terminal_command", { command }),
          tool: "run_terminal_command",
          target: command,
          summary: `ran ${command}`,
          status: "completed",
        } as any,
        1,
      );
      expect(digestArgs("run_terminal_command", { command })).not.toContain(
        "s3cr3t",
      );
    }
    saveTask(t);
    expect(fs.readFileSync(file("secrets"), "utf8")).not.toContain("s3cr3t");
    // in memory a repeat is still recognised
    expect(t.ops[1].key).toContain("PGPASSWORD=s3cr3tpw");
    for (const fine of [
      "maxTokens: 100000 is the default",
      "Use Bearer authentication for the API",
      "npm run test -- --token-limit 5",
      "http://localhost:11434/v1",
    ])
      expect(validateEntryText(fine), fine).toBeUndefined();
  });

  it("an older state never replaces a newer one", () => {
    const t = make("rev");
    t.rev = 5;
    t.followUps = ["newer"];
    expect(saveTask(t).saved).toBe(true);
    expect(saveTask({ ...t, rev: 4, followUps: [] }).saved).toBe(false);
    expect(loadTask(W, "rev")?.followUps).toEqual(["newer"]);
  });

  it("an interrupted write leaves the last complete state", () => {
    saveTask(make("crash"));
    fs.writeFileSync(`${file("crash")}.123.tmp`, '{"v":1,"id":"cra');
    expect(loadTask(W, "crash")?.id).toBe("crash");
    expect(unfinishedTasks(W).filter((t) => t.id === "crash")).toHaveLength(1);
  });

  it("a damaged file is replaced by the state before it", () => {
    const t = make("damaged");
    saveTask(t);
    saveTask({ ...t, rev: t.rev + 1, followUps: ["later"] });
    fs.writeFileSync(file("damaged"), '{"v":1,"id":"dam');
    const back = loadTask(W, "damaged");
    expect(back?.request).toBe("fix thing damaged");
    expect(fs.existsSync(`${file("damaged")}.unreadable`)).toBe(true);
    // and the task goes on from there
    expect(saveTask({ ...back!, rev: t.rev + 5 }).saved).toBe(true);
  });

  it("a state that lost what was done is not saved", () => {
    const t = make("lost");
    const change = {
      op: "c1",
      tool: "multi_edit",
      files: ["a.ts"],
      state: "applied" as const,
      at: 1,
    };
    saveTask({ ...t, changes: [change], failures: ["npm test: 1 failed"] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(saveTask({ ...t, rev: t.rev + 1 }).saved).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("changes"));
    warn.mockRestore();
    expect(loadTask(W, "lost")?.changes).toHaveLength(1);
  });

  it("a damaged file is set aside, not overwritten", () => {
    saveTask(make("bad"));
    fs.writeFileSync(file("bad"), "{oops");
    expect(loadTask(W, "bad")).toBeUndefined();
    expect(fs.existsSync(`${file("bad")}.unreadable`)).toBe(true);
  });

  it("finished tasks are not offered, and ids cannot leave the folder", () => {
    saveTask({ ...make("done"), status: "completed" });
    expect(unfinishedTasks(W).map((t) => t.id)).not.toContain("done");
    expect(() => loadTask(W, "../../x")).toThrow(/invalid/);
    expect(saveTask({ nope: true } as any).saved).toBe(false);
  });
});

describe("versions", () => {
  const repo = path.join(tmp, "repo");
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      stdio: "ignore",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: os.devNull,
        GIT_AUTHOR_NAME: "A",
        GIT_AUTHOR_EMAIL: "a@x",
        GIT_COMMITTER_NAME: "A",
        GIT_COMMITTER_EMAIL: "a@x",
      },
    });
  const ide: any = {
    getWorkspaceDirs: async () => [pathToFileURL(repo).toString()],
  };

  beforeAll(() => {
    fs.mkdirSync(repo);
    git("init", "-q", "-b", "main");
    fs.writeFileSync(path.join(repo, "a.ts"), "1\n");
    git("add", "-A");
    git("commit", "-q", "-m", "one");
    clearRepoCache();
  });

  it("stay the same while nothing happens", async () => {
    expect(await evidenceVersion(ide)).toEqual(await evidenceVersion(ide));
  });

  it("history changes with a commit, a branch and a checkout", async () => {
    const seen = new Set([(await evidenceVersion(ide)).gitHead]);
    git("commit", "-q", "--allow-empty", "-m", "two");
    seen.add((await evidenceVersion(ide)).gitHead);
    git("branch", "topic");
    seen.add((await evidenceVersion(ide)).gitHead);
    git("checkout", "-q", "topic");
    seen.add((await evidenceVersion(ide)).gitHead);
    expect(seen.size).toBe(4);
  });

  it("the index changes with staging, the workspace with reported files", async () => {
    const before = await evidenceVersion(ide);
    fs.writeFileSync(path.join(repo, "b.ts"), "1\n");
    git("add", "b.ts");
    workspaceChanged(["file:///w/src/b.ts"]);
    const after = await evidenceVersion(ide);
    expect(after.gitIndex).not.toBe(before.gitIndex);
    expect(after.gitHead).toBe(before.gitHead);
    expect(after.workspace).toBe(before.workspace + 1);
    workspaceChanged(["file:///w/.continue/memory/task.md"]);
    expect((await evidenceVersion(ide)).workspace).toBe(after.workspace);
  });
});

describe("tasks of earlier sessions", () => {
  const dir = "/w/imported";
  const id = workspaceIdOf([`file://${dir}`]);
  const now = Date.now();
  const session = (name: string, over: object = {}) =>
    fs.writeFileSync(
      path.join(tmp, `${name}.runtime.json`),
      JSON.stringify({
        sessionId: name,
        taskId: "m",
        request: `Fix the ${name} endpoint`,
        status: "interrupted",
        startedAt: now - 1000,
        updatedAt: now - 500,
        files: [],
        ops: [],
        edits: [],
        ...over,
      }),
    );
  it("are taken over once, for this workspace, if unfinished, recent and not recorded", () => {
    session("cut");
    session("known");
    session("elsewhere");
    session("finished", { status: "completed" });
    session("ancient", { updatedAt: now - 400 * 86_400_000 });
    fs.writeFileSync(path.join(tmp, "broken.runtime.json"), "{oops");
    fs.writeFileSync(
      path.join(tmp, "sessions.json"),
      JSON.stringify([
        ...["cut", "known", "finished", "ancient", "broken", "none"].map(
          (sessionId) => ({ sessionId, workspaceDirectory: `file://${dir}/` }),
        ),
        { sessionId: "elsewhere", workspaceDirectory: "/w/else" },
      ]),
    );
    saveTask({ ...make("already", id), sessions: ["known"] });
    expect(importSessionTasks(id, [`file://${dir}`])).toBe(1);
    expect(
      unfinishedTasks(id)
        .map((t) => t.id)
        .sort(),
    ).toEqual(["already", "session-cut"]);
    // a task that was dismissed does not come back
    fs.rmSync(path.join(tmp, "tasks", id, "session-cut.json"));
    expect(importSessionTasks(id, [`file://${dir}`])).toBe(0);
  });
});

describe("configuration", () => {
  it("counts as a change, the agent's own notes do not", async () => {
    const ide: any = { getWorkspaceDirs: async () => [] };
    const version = async () => JSON.stringify(await evidenceVersion(ide));
    const before = await version();
    workspaceChanged(["file:///w/.continue/memory/task.md"]);
    expect(await version()).toBe(before);
    workspaceChanged(["file:///w/.continue/rules/style.md"]);
    expect(await version()).not.toBe(before);
  });
});
