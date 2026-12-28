import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "taskstate-")),
);
vi.mock("../../util/paths", async (original) => ({
  ...(await original<object>()),
  getTasksFolderPath: () => path.join(tmp, "tasks"),
}));

import { createLedger, syncPlan } from "../../util/taskLedger";
import { saveTask, workspaceIdentity } from "../../util/taskStore";
import { updatePlanImpl } from "./plan";
import { getTaskStateImpl } from "./projectMemory";

const root = path.join(tmp, "w");
const file = (u: string) => (u.startsWith("file:") ? fileURLToPath(u) : u);
const ide: any = {
  getWorkspaceDirs: async () => [pathToFileURL(root).toString()],
  fileExists: async (u: string) => fs.existsSync(file(u)),
  readFile: async (u: string) => fs.readFileSync(file(u), "utf8"),
  writeFile: async (u: string, text: string) => {
    fs.mkdirSync(path.dirname(file(u)), { recursive: true });
    fs.writeFileSync(file(u), text);
  },
  saveFile: async () => {},
  getSearchResults: async () => "",
};
const extras = (ledgerId?: string): any => ({ ide, ledgerId, config: {} });
const taskMd = () =>
  fs.readFileSync(path.join(root, ".continue/memory/task.md"), "utf8");

async function store(id: string, request: string) {
  const { id: workspace } = await workspaceIdentity(ide);
  const t = createLedger({ id, workspace, sessionId: "s", request, now: 1 });
  t.updatedAt = Date.now();
  saveTask(t);
  return t;
}

beforeEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("task.md belongs to one task", () => {
  it("a new task starts clean instead of inheriting the plan of the last one", async () => {
    await updatePlanImpl(
      { objective: "old goal", steps: [{ text: "Old step" }] },
      extras("one"),
    );
    expect(taskMd()).toContain("<!-- task: one -->");
    await updatePlanImpl({ steps: [{ text: "New step" }] }, extras("two"));
    expect(taskMd()).toContain("New step");
    expect(taskMd()).not.toMatch(/Old step|old goal/);
  });

  it("a task taken up again brings its plan back", async () => {
    const t = await store("one", "fix it");
    syncPlan(
      t,
      [
        { text: "Read", status: "done" },
        { text: "Change", status: "pending" },
      ],
      2,
    );
    saveTask(t);
    await updatePlanImpl({ steps: [{ text: "Other" }] }, extras("two"));
    const [plan] = await updatePlanImpl(
      { set: [{ step: 2, status: "done" }] },
      extras("one"),
    );
    expect(plan.content).toContain("[x] 1. Read");
    expect(plan.content).toContain("[x] 2. Change");
  });

  it("a file from before tasks had ids is kept next to it", async () => {
    const dir = path.join(root, ".continue/memory");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "task.md"),
      "# Task state\n\n## objective\n- legacy goal\n",
    );
    await updatePlanImpl({ steps: [{ text: "New step" }] }, extras("two"));
    expect(
      fs.readFileSync(path.join(dir, "task.previous.md"), "utf8"),
    ).toContain("legacy goal");
    expect(taskMd()).not.toContain("legacy goal");
  });
});

describe("get_task_state", () => {
  it("answers by task, not by conversation, and lists what else is open", async () => {
    await store("one", "Add the supplier export");
    await store("two", "Fix the rounding");
    const [own] = await getTaskStateImpl({}, extras("one"));
    expect(own.content).toContain("Add the supplier export");
    expect(own.content).toContain("id=two");
    expect(own.content).not.toMatch(/different session/i);
    const [other] = await getTaskStateImpl(
      { task: "two", activity: true },
      extras("one"),
    );
    expect(other.content).toContain("Task: Fix the rounding");
    expect(other.content).toContain("Tool calls: 0");
    await expect(
      getTaskStateImpl({ task: "nope" }, extras("one")),
    ).rejects.toThrow(/No task "nope"/);
  });
});
