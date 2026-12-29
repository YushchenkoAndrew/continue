import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { inspectChanges, renderHunks } from "./inspect";
import { TaskJournal } from "./store";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "inspect-")));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const uri = (f: string) => pathToFileURL(path.join(tmp, "w", f)).toString();
const editor = new Map<string, string>();
const ide: any = {
  getWorkspaceDirs: async () => [pathToFileURL(path.join(tmp, "w")).toString()],
  fileExists: async (u: string) =>
    editor.has(u) || fs.existsSync(new URL(u).pathname),
  readFile: async (u: string) =>
    editor.get(u) ?? fs.readFileSync(new URL(u).pathname, "utf8"),
};
const task = { id: "s:1", description: "fix", source: "agent" as const };
let journal: TaskJournal;
let n = 0;

const disk = (f: string, text: string) =>
  fs.writeFileSync(path.join(tmp, "w", f), text);
const applied = (f: string, before: string, after: string, op = "c1") =>
  journal.record(task, [uri("")], {
    type: "modify",
    uri: uri(f),
    status: "applied",
    before,
    after,
    toolCallId: op,
  });
const inspect = (files: string[], op = "c1") =>
  inspectChanges(ide, journal, {
    journalTask: "s:1",
    changes: [{ op, files, settle: true }],
  });

beforeEach(() => {
  fs.rmSync(path.join(tmp, "w"), { recursive: true, force: true });
  fs.mkdirSync(path.join(tmp, "w"));
  editor.clear();
  journal = new TaskJournal(path.join(tmp, `j${n++}`));
});

describe("what an accepted edit left behind", () => {
  it("saved: counts and the diff that resulted", async () => {
    disk("a.ts", "one\nTWO\nthree\n");
    applied("a.ts", "one\ntwo\n", "one\nTWO\nthree\n");
    expect(await inspect(["a.ts"])).toEqual([
      {
        op: "c1",
        path: "a.ts",
        state: "saved",
        added: 2,
        removed: 1,
        diff: "@@ line 2\n-two\n+TWO\n+three",
      },
    ]);
  });

  it("not saved: the editor has text the disk does not", async () => {
    disk("a.ts", "one\n");
    editor.set(uri("a.ts"), "two\n");
    applied("a.ts", "one\n", "two\n");
    expect((await inspect(["a.ts"]))[0].state).toBe("unsaved");
    disk("a.ts", "two\r\n"); // line endings are the editor's business
    expect((await inspect(["a.ts"]))[0].state).toBe("saved");
  });

  it("missing, deleted on purpose, and not known to the history", async () => {
    applied("gone.ts", "", "x\n");
    expect((await inspect(["gone.ts"]))[0].state).toBe("missing");
    journal.record(task, [uri("")], {
      type: "delete",
      uri: uri("old.ts"),
      status: "applied",
      before: "x\n",
      after: "",
      toolCallId: "c2",
    });
    expect((await inspect(["old.ts"], "c2"))[0].state).toBe("saved");
    disk("other.ts", "x\n");
    expect(await inspect(["other.ts"], "c9")).toMatchObject([
      { state: "saved", added: 0 },
    ]);
  });

  it("waits for a save that is under way, and says nothing about files it cannot compare", async () => {
    disk("a.ts", "one\n");
    editor.set(uri("a.ts"), "two\n");
    setTimeout(() => disk("a.ts", "two\n"), 150);
    expect((await inspect(["a.ts"]))[0].state).toBe("saved");
    disk("n.ipynb", "{}");
    editor.set(uri("n.ipynb"), "cell");
    expect((await inspect(["n.ipynb"]))[0].state).toBe("unknown");
    disk("big.ts", "ї".repeat(60_000)); // 120 kB, handed out as its first 100 kB
    editor.set(uri("big.ts"), "ї".repeat(50_000));
    expect((await inspect(["big.ts"]))[0].state).toBe("unknown");
  });

  it("the diff is bounded and masks keys the way a Git diff does", () => {
    const hunk = (before: string[], after: string[]) => ({
      line: 0,
      oldLine: 0,
      before,
      after,
      ctxBefore: [],
      ctxAfter: [],
    });
    const long = renderHunks([
      hunk(
        [],
        Array.from({ length: 500 }, (_, i) => `l${i}`),
      ),
    ]);
    expect(long.split("\n")).toHaveLength(61);
    expect(long).toContain("441 more lines");
    const key = renderHunks([
      hunk(
        [
          "-----BEGIN RSA PRIVATE KEY-----",
          "MIIEabc",
          "-----END RSA PRIVATE KEY-----",
        ],
        ['password = "hunter2hunter2"'],
      ),
    ]);
    expect(key).not.toMatch(/MIIEabc|hunter2/);
  });
});
