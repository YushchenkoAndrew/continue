import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({ workspace: { workspaceFolders: [] } }));

import { currentChange, withTask } from "./context";

const task = (id: string) => ({
  id,
  description: id,
  source: "agent" as const,
});
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("the task a change belongs to", () => {
  it("stays apart when requests overlap", async () => {
    const run = (id: string, first: number, second: number) =>
      withTask(task(id), { toolCallId: `call-${id}` }, async () => {
        await pause(first);
        const before = currentChange("x").task.id;
        await pause(second);
        const after = currentChange("x");
        return [before, after.task.id, after.toolCallId];
      });
    const [a, b] = await Promise.all([run("a", 1, 15), run("b", 6, 1)]);
    expect(a).toEqual(["a", "a", "call-a"]);
    expect(b).toEqual(["b", "b", "call-b"]);
  });

  it("gives an action started by hand a task of its own", async () => {
    const one = currentChange("Insert at cursor");
    const two = currentChange("Insert at cursor");
    expect(one.task.source).toBe("command");
    expect(one.task.id).not.toBe(two.task.id);
  });
});
