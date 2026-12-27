import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { EditHistory } from "../proposal/history";
import { applyResolved, createProposal } from "../proposal/proposal";
import { applyTransaction, FileOperation } from "../proposal/transaction";

import { computeHunks, invertHunks, lineChanges } from "./hunks";
import { recordTransaction } from "./record";
import { planRevert, revertOperations } from "./revert";
import { MAX_OP_CHARS, Retention, TaskJournal } from "./store";
import { memoryWorkspace } from "./testWorkspace";
import { TaskRef, taskStatus } from "./types";

const WS = "file:///w";
const uri = (name: string) => `${WS}/${name}`;
const task = (id = "s1:u1"): TaskRef => ({
  id,
  description: "Improve supplier event timeline",
  sessionId: "s1",
  source: "agent",
});

const SRC = Array.from({ length: 30 }, (_, i) => `const line${i} = ${i};`).join(
  "\n",
);
const edit = (text: string, n: number, to: string) =>
  text.replace(`const line${n} = ${n};`, to);

let dir: string;
let clock = 1_000_000;
let retention: Retention;
let journal: TaskJournal;
const make = () =>
  new TaskJournal(dir, {
    now: () => ++clock,
    retention: () => retention,
    isSensitive: (u) => u.endsWith(".env"),
  });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "journal-"));
  retention = { maxTasks: 50, maxDays: 30, maxBytes: 10_000_000 };
  journal = make();
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Apply through the real transaction and record it, as the extension does. */
async function apply(
  ws: ReturnType<typeof memoryWorkspace>,
  ops: FileOperation[],
  ref = task(),
  confirm?: () => Promise<boolean>,
) {
  const result = await applyTransaction(ws.port, ops, {
    history: new EditHistory(),
    description: "edit",
    confirm,
  });
  recordTransaction(journal, ref, [WS], ops, result, { description: "edit" });
  return result;
}

const modify = (
  ws: ReturnType<typeof memoryWorkspace>,
  name: string,
  content: string,
): FileOperation => ({
  type: "modify",
  uri: uri(name),
  base: ws.files.get(uri(name))!,
  changes: lineChanges(ws.files.get(uri(name))!, content),
});

const revert = (
  ws: ReturnType<typeof memoryWorkspace>,
  taskId = "s1:u1",
  opIds?: string[],
) =>
  revertOperations(
    {
      journal,
      port: ws.port,
      history: new EditHistory(),
      confirm: async () => true,
    },
    taskId,
    opIds,
  );

describe("hunks", () => {
  const cases: [string, string][] = [
    ["a\nb\nc", "a\nB\nc"],
    ["a\nb\nc\n", "a\nb\nc\nd\n"],
    ["a\nb\nc", "b\nc"],
    ["a\nb\nc", "a\nb"],
    ["a", ""],
    ["", "x\ny\n"],
    ["a\r\nb\r\n", "a\r\nz\r\n"],
    [SRC, edit(edit(SRC, 2, "two"), 25, "x\ny\nz")],
  ];
  it.each(cases)("inverts exactly (%#)", (before, after) => {
    const inv = invertHunks(after, computeHunks(before, after), true);
    expect(inv).toEqual({ ok: true, text: before });
  });

  it.each(cases)("lineChanges rebuilds the new text (%#)", (before, after) => {
    const p = createProposal(before, {
      uri: "u",
      version: 0,
      kind: "patch",
      changes: lineChanges(before, after),
    });
    const changes = p.changes.map((c) => ({ ...c, moved: false }));
    expect(applyResolved(before, changes)).toBe(after);
  });

  it("finds the block again after edits elsewhere, not after edits to it", () => {
    const after = edit(SRC, 10, "const changed = true;");
    const hunks = computeHunks(SRC, after);
    const shifted = "// header\n// more\n" + edit(after, 20, "user");
    const r = invertHunks(shifted, hunks, false);
    expect(r).toEqual({
      ok: true,
      text: "// header\n// more\n" + edit(SRC, 20, "user"),
    });
    expect(
      invertHunks(after.replace("changed", "mine"), hunks, false),
    ).toMatchObject({ ok: false, reason: "original-changed" });
  });

  it("refuses when the changed block occurs twice", () => {
    const hunks = computeHunks(
      "a\nb\nc\nd\n",
      "a\nb\nconst total = compute(values);\nc\nd\n",
    );
    const copy = "a\nb\nconst total = compute(values);\nc\nd\n\n";
    expect(invertHunks(copy + copy, hunks, false)).toMatchObject({
      ok: false,
      reason: "ambiguous-anchor",
    });
  });
});

describe("task journal", () => {
  it("groups operations by task and survives a reload", async () => {
    const ws = memoryWorkspace({ [uri("a.ts")]: SRC, [uri("b.ts")]: SRC });
    await apply(ws, [
      modify(ws, "a.ts", edit(SRC, 1, "one")),
      modify(ws, "b.ts", edit(SRC, 2, "two")),
    ]);
    await apply(ws, [{ type: "create", uri: uri("c.ts"), content: "new\n" }]);
    journal.finish(task(), [WS], "completed");

    const reloaded = make();
    const [summary] = reloaded.list();
    expect(summary).toMatchObject({
      description: "Improve supplier event timeline",
      operations: 3,
      files: ["a.ts", "b.ts", "c.ts"],
      outcome: "completed",
      workspaces: [WS],
    });
    expect(taskStatus(summary)).toBe("completed");
    expect(reloaded.get("s1:u1")!.ops.map((o) => o.type)).toEqual([
      "modify",
      "modify",
      "create",
    ]);
    // the list never needs the operations
    expect((summary as any).ops).toBeUndefined();
  });

  it("does not call a task with a failed edit completed", async () => {
    const ws = memoryWorkspace({ [uri("a.ts")]: SRC });
    await apply(ws, [modify(ws, "a.ts", edit(SRC, 1, "one"))]);
    ws.state.fail = true;
    await apply(ws, [modify(ws, "a.ts", edit(SRC, 5, "five"))]);
    journal.finish(task(), [WS], "completed");
    const [s] = journal.list();
    expect(s.counts).toMatchObject({ applied: 1, failed: 1 });
    expect(taskStatus(s)).toBe("problems");
  });

  it("records rejected and conflicted changes with what was proposed", async () => {
    const ws = memoryWorkspace({ [uri("a.ts")]: SRC });
    await apply(
      ws,
      [modify(ws, "a.ts", edit(SRC, 1, "one"))],
      task(),
      async () => false,
    );
    const stale = modify(ws, "a.ts", edit(SRC, 2, "two"));
    ws.files.set(uri("a.ts"), edit(SRC, 2, "typed by the user"));
    await apply(ws, [stale]);
    const ops = journal.get("s1:u1")!.ops;
    expect(ops.map((o) => [o.status, o.hunks[0].after])).toEqual([
      ["rejected", ["one"]],
      ["conflicted", ["two"]],
    ]);
    expect(ws.files.get(uri("a.ts"))).toContain("typed by the user");
  });

  it("separates workspaces and tasks, filters and searches", async () => {
    const ws = memoryWorkspace({ [uri("a.ts")]: SRC });
    await apply(ws, [modify(ws, "a.ts", edit(SRC, 1, "one"))]);
    journal.record(
      { ...task("s2:u9"), description: "Other" },
      ["file:///other"],
      {
        type: "create",
        uri: "file:///other/z.ts",
        status: "applied",
        after: "z",
      },
    );
    expect(journal.list().map((t) => t.id)).toEqual(["s2:u9", "s1:u1"]);
    expect(journal.list({ workspaces: [WS] }).map((t) => t.id)).toEqual([
      "s1:u1",
    ]);
    expect(journal.list({ query: "z.ts" }).map((t) => t.id)).toEqual(["s2:u9"]);
    expect(journal.list({ status: "reverted" })).toEqual([]);
    expect(journal.clear([WS])).toBe(1);
    expect(journal.list().map((t) => t.id)).toEqual(["s2:u9"]);
    journal.clear();
    expect(journal.list()).toEqual([]);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("keeps the newest tasks within the retention limits", () => {
    retention = { maxTasks: 3, maxDays: 30, maxBytes: 10_000_000 };
    for (let i = 0; i < 6; i++) {
      journal.record(task(`t${i}`), [WS], {
        type: "create",
        uri: uri(`${i}.ts`),
        status: "applied",
        after: "x",
      });
    }
    expect(journal.list().map((t) => t.id)).toEqual(["t5", "t4", "t3"]);
    clock += 40 * 86_400_000;
    journal.prune();
    expect(journal.list()).toEqual([]);
  });

  it("drops old tasks when the history grows past its size limit", () => {
    retention = { maxTasks: 50, maxDays: 30, maxBytes: 3000 };
    for (let i = 0; i < 6; i++) {
      journal.record(task(`t${i}`), [WS], {
        type: "create",
        uri: uri(`${i}.ts`),
        status: "applied",
        after: "x".repeat(900),
      });
    }
    const ids = journal.list().map((t) => t.id);
    expect(ids[0]).toBe("t5");
    expect(ids.length).toBeLessThan(4);
  });

  it("sets damaged files aside and leaves newer formats alone", () => {
    journal.record(task("a"), [WS], {
      type: "create",
      uri: uri("a"),
      status: "applied",
      after: "x",
    });
    journal.record(task("b"), [WS], {
      type: "create",
      uri: uri("b"),
      status: "applied",
      after: "x",
    });
    const names = fs.readdirSync(dir);
    const summaryOfA = names.find(
      (n) =>
        !n.includes(".ops") &&
        JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")).id === "a",
    )!;
    // a lost summary is rebuilt from the operations
    fs.writeFileSync(path.join(dir, summaryOfA), "{broken");
    expect(
      journal
        .list()
        .map((t) => t.id)
        .sort(),
    ).toEqual(["a", "b"]);
    expect(fs.readdirSync(dir)).toContain(`${summaryOfA}.corrupt`);
    // lost operations: the task cannot be opened, nothing crashes
    const opsOfA = summaryOfA.replace(".json", ".ops.json");
    fs.writeFileSync(path.join(dir, opsOfA), "garbage");
    expect(journal.get("a")).toBeUndefined();
    // a file of a newer format is neither shown nor touched
    const future = JSON.stringify({ v: 99, id: "z" });
    fs.writeFileSync(path.join(dir, "0123456789abcdef0123.ops.json"), future);
    expect(journal.list().some((t) => t.id === "z")).toBe(false);
    expect(
      fs.readFileSync(path.join(dir, "0123456789abcdef0123.ops.json"), "utf8"),
    ).toBe(future);
  });

  it("never stores the text of sensitive or oversized changes", async () => {
    const ws = memoryWorkspace({
      [uri(".env")]: "KEY=secret-one\n",
      [uri("big.ts")]: "x\n",
    });
    await apply(ws, [modify(ws, ".env", "KEY=secret-two\n")]);
    await apply(ws, [modify(ws, "big.ts", "y".repeat(MAX_OP_CHARS + 1))]);
    const stored = fs
      .readdirSync(dir)
      .map((n) => fs.readFileSync(path.join(dir, n), "utf8"))
      .join("");
    expect(stored).not.toContain("secret-");
    expect(stored.length).toBeLessThan(5000);
    expect(journal.get("s1:u1")!.ops.map((o) => o.notStored)).toEqual([
      "sensitive",
      "too-large",
    ]);
    const r = await revert(ws);
    expect(r.status).toBe("conflict");
    expect(ws.files.get(uri(".env"))).toBe("KEY=secret-two\n");
  });

  it("keeps one operation for a bookkeeping file rewritten many times", () => {
    let text = "";
    for (const next of ["a\n", "a\nb\n", "a\nb\nc\n"]) {
      journal.record(task(), [WS], {
        type: text ? "modify" : "create",
        uri: uri(".continue/memory/task.md"),
        status: "applied",
        before: text,
        after: next,
        internal: true,
      });
      text = next;
    }
    const t = journal.get("s1:u1")!;
    expect(t.ops).toHaveLength(1);
    expect(t.ops[0].type).toBe("create");
    expect(t.operations).toBe(0);
    expect(invertHunks(text, t.ops[0].hunks, true)).toEqual({
      ok: true,
      text: "",
    });
  });

  it("follows a rename made in the editor", async () => {
    const ws = memoryWorkspace({ [uri("a.ts")]: SRC });
    await apply(ws, [modify(ws, "a.ts", edit(SRC, 3, "three"))]);
    ws.files.set(uri("moved.ts"), ws.files.get(uri("a.ts"))!);
    ws.files.delete(uri("a.ts"));
    journal.renamed(uri("a.ts"), uri("moved.ts"));
    expect(journal.get("s1:u1")!.ops[0].path).toBe("moved.ts");
    expect((await revert(ws)).status).toBe("reverted");
    expect(ws.files.get(uri("moved.ts"))).toBe(SRC);
  });
});

describe("revert", () => {
  const two = () => memoryWorkspace({ [uri("a.ts")]: SRC, [uri("b.ts")]: SRC });

  it("reverts one operation and leaves the others", async () => {
    const ws = two();
    await apply(ws, [modify(ws, "a.ts", edit(SRC, 1, "one"))]);
    await apply(ws, [modify(ws, "b.ts", edit(SRC, 2, "two"))]);
    const [first] = journal.get("s1:u1")!.ops;
    const r = await revert(ws, "s1:u1", [first.id]);
    expect(r.status).toBe("reverted");
    expect(ws.files.get(uri("a.ts"))).toBe(SRC);
    expect(ws.files.get(uri("b.ts"))).toContain("two");
    const t = journal.get("s1:u1")!;
    expect(t.ops.map((o) => [o.status, !!o.revertOf])).toEqual([
      ["reverted", false],
      ["applied", false],
      ["applied", true],
    ]);
    expect(t.ops[0].revertedBy).toBe(t.ops[2].id);
    expect(taskStatus(t)).toBe("partly-reverted");
    // a second time there is nothing left to do for it
    expect((await revert(ws, "s1:u1", [first.id])).status).toBe("nothing");
  });

  it("reverts a whole task with several edits of one file, a new and a deleted file", async () => {
    const ws = two();
    const v1 = edit(SRC, 1, "one");
    const v2 = edit(v1, 1, "one, again");
    await apply(ws, [modify(ws, "a.ts", v1)]);
    await apply(ws, [modify(ws, "a.ts", v2)]);
    await apply(ws, [{ type: "create", uri: uri("new.ts"), content: "n\n" }]);
    await apply(ws, [{ type: "delete", uri: uri("b.ts"), base: SRC }]);
    const r = await revert(ws);
    expect(r).toMatchObject({ status: "reverted", conflicts: [] });
    expect([...ws.files]).toEqual([
      [uri("a.ts"), SRC],
      [uri("b.ts"), SRC],
    ]);
    expect(taskStatus(journal.get("s1:u1")!)).toBe("reverted");
  });

  it("keeps what the user typed after the change", async () => {
    const ws = two();
    await apply(ws, [modify(ws, "a.ts", edit(SRC, 10, "const ai = 1;"))]);
    const typed = "// mine\n" + edit(ws.files.get(uri("a.ts"))!, 25, "my own");
    ws.files.set(uri("a.ts"), typed);
    expect((await revert(ws)).status).toBe("reverted");
    expect(ws.files.get(uri("a.ts"))).toBe(
      "// mine\n" + edit(SRC, 25, "my own"),
    );
  });

  it("reverts what is safe and reports the rest", async () => {
    const ws = two();
    await apply(ws, [
      modify(ws, "a.ts", edit(SRC, 1, "one")),
      modify(ws, "b.ts", edit(SRC, 2, "two")),
    ]);
    const mine = ws.files.get(uri("b.ts"))!.replace("two", "two, fixed by me");
    ws.files.set(uri("b.ts"), mine);
    const seen: number[] = [];
    const r = await revertOperations(
      {
        journal,
        port: ws.port,
        history: new EditHistory(),
        confirm: async (files, plan) => {
          seen.push(files.length, plan.conflicts.length);
          return true;
        },
      },
      "s1:u1",
    );
    expect(seen).toEqual([1, 1]);
    expect(r.status).toBe("partial");
    expect(r.conflicts).toMatchObject([{ path: "b.ts" }]);
    expect(ws.files.get(uri("a.ts"))).toBe(SRC);
    expect(ws.files.get(uri("b.ts"))).toBe(mine);
    const ops = journal.get("s1:u1")!.ops;
    expect(ops[1].status).toBe("applied");
    expect(ops.find((o) => o.status === "conflicted")?.revertOf).toBe(
      ops[1].id,
    );
  });

  it("does not delete a created file that was changed, or overwrite a recreated one", async () => {
    const ws = two();
    await apply(ws, [{ type: "create", uri: uri("n.ts"), content: "n\n" }]);
    await apply(ws, [{ type: "delete", uri: uri("b.ts"), base: SRC }]);
    ws.files.set(uri("n.ts"), "n\nmine\n");
    ws.files.set(uri("b.ts"), "recreated");
    const r = await revert(ws);
    expect(r.status).toBe("conflict");
    expect(r.conflicts).toHaveLength(2);
    expect(ws.files.get(uri("n.ts"))).toBe("n\nmine\n");
    expect(ws.files.get(uri("b.ts"))).toBe("recreated");
  });

  it("moves a renamed file back, with later edits, unless the old path is taken", async () => {
    const ws = two();
    await apply(ws, [
      { type: "rename", uri: uri("a.ts"), to: uri("c.ts"), base: SRC },
    ]);
    ws.files.set(uri("c.ts"), "edited\n" + SRC);
    ws.files.set(uri("a.ts"), "taken");
    expect((await revert(ws)).status).toBe("conflict");
    ws.files.delete(uri("a.ts"));
    expect((await revert(ws)).status).toBe("reverted");
    expect(ws.files.get(uri("a.ts"))).toBe("edited\n" + SRC);
    expect(ws.files.has(uri("c.ts"))).toBe(false);
  });

  it("touches nothing when the preview is declined or the apply fails", async () => {
    const ws = two();
    await apply(ws, [modify(ws, "a.ts", edit(SRC, 1, "one"))]);
    const after = ws.files.get(uri("a.ts"));
    const declined = await revertOperations(
      {
        journal,
        port: ws.port,
        history: new EditHistory(),
        confirm: async () => false,
      },
      "s1:u1",
    );
    expect(declined.status).toBe("cancelled");
    expect(journal.get("s1:u1")!.ops).toHaveLength(1);
    ws.state.fail = true;
    const failed = await revert(ws);
    expect(failed.status).toBe("conflict");
    expect(ws.files.get(uri("a.ts"))).toBe(after);
    expect(journal.get("s1:u1")!.ops[0].status).toBe("applied");
  });

  it("notices a change made while the preview was open", async () => {
    const ws = two();
    await apply(ws, [modify(ws, "a.ts", edit(SRC, 1, "one"))]);
    const r = await revertOperations(
      {
        journal,
        port: ws.port,
        history: new EditHistory(),
        confirm: async () => {
          ws.files.set(uri("a.ts"), edit(SRC, 1, "typed during preview"));
          return true;
        },
      },
      "s1:u1",
    );
    expect(r.status).toBe("conflict");
    expect(ws.files.get(uri("a.ts"))).toContain("typed during preview");
  });

  it("plans nothing for an empty selection", async () => {
    const ws = two();
    expect(await planRevert([], ws.port)).toMatchObject({ operations: [] });
    expect((await revert(ws, "unknown")).status).toBe("nothing");
  });
});

describe("transaction concurrency", () => {
  it("refuses a file with a pending review or typed into before apply", async () => {
    const ws = memoryWorkspace({ [uri("a.ts")]: SRC });
    const op = modify(ws, "a.ts", edit(SRC, 1, "one"));
    ws.state.busy.add(uri("a.ts"));
    expect(await apply(ws, [op])).toMatchObject({
      status: "conflict",
      reason: "review-pending",
    });
    ws.state.busy.clear();
    ws.state.typed.add(uri("a.ts"));
    expect(await apply(ws, [op])).toMatchObject({
      status: "conflict",
      reason: "original-changed",
    });
    expect(ws.state.applies).toBe(0);
  });

  it("runs transactions on one file one after the other, others freely", async () => {
    const ws = memoryWorkspace({ [uri("a.ts")]: SRC, [uri("b.ts")]: SRC });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = ws.port.apply;
    let first = true;
    ws.port.apply = async (edits) => {
      if (first) {
        first = false;
        await gate;
      }
      return slow(edits);
    };
    const one = apply(ws, [modify(ws, "a.ts", edit(SRC, 1, "one"))]);
    const same = apply(ws, [modify(ws, "a.ts", edit(SRC, 20, "twenty"))]);
    const other = apply(ws, [modify(ws, "b.ts", edit(SRC, 2, "two"))]);
    await expect(other).resolves.toMatchObject({ status: "applied" });
    release();
    await Promise.all([one, same]);
    expect(ws.files.get(uri("a.ts"))).toContain("one");
    expect(ws.files.get(uri("a.ts"))).toContain("twenty");
  });

  it("does not apply the same change twice", async () => {
    const ws = memoryWorkspace({ [uri("a.ts")]: SRC });
    const op = modify(ws, "a.ts", edit(SRC, 1, "const added = 1;"));
    const [a, b] = await Promise.all([apply(ws, [op]), apply(ws, [op])]);
    expect([a.status, b.status].sort()).toEqual(["applied", "noop"]);
  });
});
