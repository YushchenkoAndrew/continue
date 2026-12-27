import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ToolExtras } from "../..";
import { setTaskJournal } from "../../edit/journal";
import { TaskJournal } from "../../edit/journal/store";
import { memoryWorkspace } from "../../edit/journal/testWorkspace";
import { writeAsAi } from "./aiWrite";

const URI = "file:///ws/a.ts";
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiwrite-"));
  setTaskJournal(new TaskJournal(dir, { isSensitive: () => false }));
});
afterEach(() => {
  setTaskJournal(undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

function extras(saved: boolean) {
  const { port, files } = memoryWorkspace({ [URI]: "one\n" });
  port.save = async () => saved;
  const ide = {
    getWorkspacePort: () => port,
    getWorkspaceDirs: async () => ["file:///ws"],
  };
  return { extras: { ide } as unknown as ToolExtras, files };
}

const write = (e: ToolExtras) =>
  writeAsAi(e, URI, "two\n", { description: "test", base: "one\n" });

describe("writeAsAi", () => {
  it("writes and saves", async () => {
    const { extras: e, files } = extras(true);
    await write(e);
    expect(files.get(URI)).toBe("two\n");
  });

  it("does not report success when the file could not be saved", async () => {
    await expect(write(extras(false).extras)).rejects.toThrow(
      "could not be saved",
    );
  });
});
