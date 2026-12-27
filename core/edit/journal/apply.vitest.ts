import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ToolExtras } from "../..";
import { writeAsAi } from "../../tools/implementations/aiWrite";

import { operationSides, taskSides } from "./diffView";
import { rebaseEdit } from "./rebase";
import { reviewOperation } from "./review";
import { setTaskJournal } from "./index";
import { recordTransaction } from "./record";
import { TaskJournal } from "./store";
import { memoryWorkspace } from "./testWorkspace";
import { TaskRef, taskStatus } from "./types";
import { applyTransaction, FileOperation } from "../proposal/transaction";
import { EditHistory } from "../proposal/history";

const WS = "file:///w";
const uri = (n: string) => `${WS}/${n}`;
const task: TaskRef = { id: "s:u", description: "d", source: "agent" };
const SRC = Array.from({ length: 20 }, (_, i) => `const l${i} = ${i};`).join(
  "\n",
);
const edit = (text: string, n: number, to: string) =>
  text.replace(`const l${n} = ${n};`, to);

let dir: string;
let journal: TaskJournal;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "apply-"));
  journal = new TaskJournal(dir, { isSensitive: () => false });
  setTaskJournal(journal);
});
afterEach(() => {
  setTaskJournal(undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("an edit computed from text that has since changed", () => {
  const proposed = edit(SRC, 10, "const l10 = 'ai';");

  it("keeps what was typed elsewhere in the meantime", () => {
    const current = edit(SRC, 2, "const l2 = 'typed';");
    const res = rebaseEdit(SRC, proposed, current);
    expect(res).toEqual({
      ok: true,
      moved: true,
      content: edit(current, 10, "const l10 = 'ai';"),
    });
  });

  it("is refused when the same lines were typed into", () => {
    const current = edit(SRC, 10, "const l10 = 'typed';");
    expect(rebaseEdit(SRC, proposed, current).ok).toBe(false);
  });

  it("is refused when the read was cut off and the change is at the cut", () => {
    const base = "x\n".repeat(50_000) + "end";
    const current = `${base} of a longer line\nand more\n`;
    expect(rebaseEdit(base, `${base}!`, current)).toEqual({
      ok: false,
      reason: "read-truncated",
    });
  });
});

describe("what an inline review left", () => {
  const proposed = edit(edit(SRC, 3, "A3"), 15, "A15");

  it("is applied when everything was accepted", () => {
    const op = reviewOperation(uri("a"), {
      before: SRC,
      proposed,
      decided: proposed,
    });
    expect(op).toMatchObject({ status: "applied", after: proposed });
    expect(op?.partial).toBeUndefined();
  });

  it("is rejected when everything was rejected", () => {
    const op = reviewOperation(uri("a"), {
      before: SRC,
      proposed,
      decided: SRC,
    });
    expect(op).toMatchObject({ status: "rejected", after: proposed });
  });

  it("never counts the user's own typing as the AI's change", () => {
    const decided = edit(proposed, 9, "typed by hand");
    const op = reviewOperation(uri("a"), {
      before: SRC,
      proposed,
      decided,
    });
    expect(op?.partial).toBe(true);
    expect(op?.hunks?.flatMap((h) => h.after)).toEqual(["A3", "A15"]);
  });
});

describe("core tools write through the transaction", () => {
  const extras = (ws: ReturnType<typeof memoryWorkspace>) =>
    ({
      ide: {
        getWorkspacePort: () => ws.port,
        getWorkspaceDirs: async () => [WS],
      },
      task,
      toolCallId: "call-1",
      tool: { function: { name: "create_new_file" } },
    }) as unknown as ToolExtras;

  it("records a created file under the task", async () => {
    const ws = memoryWorkspace();
    await writeAsAi(extras(ws), uri("new.ts"), "export {};\n", {
      description: "Create new.ts",
    });
    expect(ws.files.get(uri("new.ts"))).toBe("export {};\n");
    expect(journal.get(task.id)?.ops).toMatchObject([
      { type: "create", status: "applied", toolCallId: "call-1" },
    ]);
  });

  it("does not replace a file that appeared meanwhile, and says so", async () => {
    const ws = memoryWorkspace({ [uri("new.ts")]: "mine\n" });
    await expect(
      writeAsAi(extras(ws), uri("new.ts"), "theirs\n", {
        description: "Create new.ts",
      }),
    ).rejects.toThrow(/Nothing was written/);
    expect(ws.files.get(uri("new.ts"))).toBe("mine\n");
    expect(journal.get(task.id)?.ops[0].status).toBe("conflicted");
    expect(taskStatus(journal.get(task.id)!)).toBe("problems");
  });

  it("throws when the editor refuses the write", async () => {
    const ws = memoryWorkspace();
    ws.state.fail = true;
    await expect(
      writeAsAi(extras(ws), uri("n"), "x", { description: "Create n" }),
    ).rejects.toThrow(/could not write/);
    expect(journal.get(task.id)?.ops[0].status).toBe("failed");
  });
});

describe("edits that changed nothing", () => {
  it("are recorded once when the turn ends", () => {
    const attempt = {
      toolCallId: "c1",
      tool: "multi_edit",
      files: ["a.ts"],
      uris: [uri("a.ts")],
      status: "rejected" as const,
    };
    journal.finish(task, [WS], "cancelled", [attempt]);
    journal.finish(task, [WS], "cancelled", [attempt]);
    const recorded = journal.get(task.id)!;
    expect(recorded.ops).toHaveLength(1);
    expect(taskStatus(recorded)).toBe("rejected");
    expect(recorded.files).toEqual([]);
    expect(journal.list({})).toHaveLength(1);
  });

  it("do not create a task when there are none", () => {
    journal.finish(task, [WS], "completed");
    expect(journal.list({})).toEqual([]);
  });
});

describe("what the review screen shows", () => {
  const change = async (
    ws: ReturnType<typeof memoryWorkspace>,
    operations: FileOperation[],
  ) => {
    const result = await applyTransaction(ws.port, operations, {
      history: new EditHistory(),
      description: "d",
    });
    recordTransaction(journal, task, [WS], operations, result, {
      description: "d",
    });
    return journal.get(task.id)!.ops;
  };
  const modify = (name: string, base: string, to: string): FileOperation => ({
    type: "modify",
    uri: uri(name),
    base,
    changes: [{ start: 0, end: base.length, replacement: to }],
  });

  it("is the whole change of a task, over several edits of one file", async () => {
    const one = edit(SRC, 3, "A3");
    const two = edit(one, 15, "A15");
    const ws = memoryWorkspace({ [uri("a")]: SRC });
    await change(ws, [modify("a", SRC, one)]);
    const ops = await change(ws, [modify("a", one, two)]);
    const [side] = await taskSides(ops, async (u) => ws.files.get(u));
    expect(side).toMatchObject({
      before: SRC,
      after: two,
      recordedOnly: false,
    });
  });

  it("is an empty left side for a created file", async () => {
    const ws = memoryWorkspace();
    const ops = await change(ws, [
      { type: "create", uri: uri("n"), content: "new\n" },
    ]);
    expect(operationSides(ops[0], "new\n")).toMatchObject({
      before: "",
      after: "new\n",
    });
  });

  it("is labelled as recorded lines once the file has moved on", async () => {
    const one = edit(SRC, 3, "A3");
    const ws = memoryWorkspace({ [uri("a")]: SRC });
    const ops = await change(ws, [modify("a", SRC, one)]);
    const side = operationSides(ops[0], `${one}\n// later`);
    expect(side.recordedOnly).toBe(true);
    expect(side.after).toContain("A3");
    expect(side.label).toContain("recorded lines only");
  });
});
