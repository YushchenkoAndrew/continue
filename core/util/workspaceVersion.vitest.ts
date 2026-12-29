import { beforeEach, describe, expect, it } from "vitest";

import type { IDE } from "..";
import {
  changedSince,
  evidenceVersion,
  setWorkspaceWatched,
  toolChangedWorkspace,
  workspaceChanged,
} from "./workspaceVersion";

const ide = {
  getWorkspaceDirs: async () => [],
  fileExists: async () => true,
} as unknown as IDE;
const now = async () => (await evidenceVersion(ide)).workspace;

beforeEach(() => setWorkspaceWatched(true));

describe("what counts as a change of the workspace", () => {
  it("names the files that changed since a state, as long as they are known", async () => {
    const before = await now();
    expect(changedSince(before)).toEqual({ files: [], structure: false });
    workspaceChanged(["file:///w/a.ts"], false);
    workspaceChanged(["file:///w/node_modules/x.js"]); // says nothing about source
    workspaceChanged(["file:///w/b.ts", "file:///w/a.ts"], false);
    expect(changedSince(before)).toEqual({
      files: ["file:///w/a.ts", "file:///w/b.ts"],
      structure: false,
    });
    expect((await evidenceVersion(ide, before)).changed?.files).toHaveLength(2);
    workspaceChanged(["file:///w/c.ts"]);
    expect(changedSince(before)?.structure).toBe(true);
    workspaceChanged(); // a command: anything
    expect(changedSince(before)).toBeUndefined();
    expect(changedSince(await now())).toEqual({ files: [], structure: false });
  });

  it("a plan, a note, or a test run is none while the files are watched", async () => {
    const before = await now();
    for (const tool of ["update_plan", "save_task_state", "run_tests"])
      await toolChangedWorkspace(ide, tool);
    expect(await now()).toBe(before);
    await toolChangedWorkspace(ide, "run_terminal_command");
    expect(await now()).toBe(before + 1);
    setWorkspaceWatched(false);
    await toolChangedWorkspace(ide, "run_tests");
    expect(await now()).toBe(before + 2);
  });

  it("too long ago to tell is not taken for nothing", async () => {
    const before = await now();
    for (let i = 0; i < 250; i++) workspaceChanged([`file:///w/${i}.ts`]);
    expect(changedSince(before)).toBeUndefined();
  });
});
