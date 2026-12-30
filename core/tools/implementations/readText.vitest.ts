import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { IDE } from "../..";
import FileSystemIde from "../../util/filesystem";
import { checkCall } from "../approval/boundary";
import { callTool } from "../callTool";
import { multiEditTool, readFileTool } from "../definitions";

/** Files as they are on a disk: large, empty, unreadable, in other encodings. */

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "text-")));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const ide = new (FileSystemIde as any)(dir) as IDE;
ide.getWorkspaceDirs = async () => [pathToFileURL(dir).toString()];
const read = ide.readFile.bind(ide);
/** As VsCodeIde does it: nothing for a file that is too large or cannot be read. */
ide.readFile = async (uri) => {
  try {
    const text = await read(uri);
    return Buffer.byteLength(text) > 1_000_000 ? "" : text;
  } catch {
    return "";
  }
};
const write = (name: string, data: string | Buffer) =>
  fs.writeFileSync(path.join(dir, name), data);
const readFile = async (args: object) => {
  const r = await callTool(
    readFileTool,
    {
      id: "c",
      type: "function",
      function: { name: "read_file", arguments: JSON.stringify(args) },
    },
    {
      ide,
      tool: readFileTool,
      config: { selectedModelByRole: { chat: { contextLength: 32768 } } },
    } as any,
  );
  return r.errorMessage ?? r.contextItems.map((c) => c.content).join("\n");
};
const edit = (filepath: string, old_string = "b", new_string = "c") =>
  checkCall(
    multiEditTool,
    { filepath, edits: [{ old_string, new_string }] },
    ide,
    "c",
  );

describe("read_file says what it has read", () => {
  it("a file of several megabytes: its real length, and lines from its end", async () => {
    const lines = Array.from(
      { length: 60_000 },
      (_, i) => `const v${i + 1} = "Привіт ${i + 1}";`,
    );
    write("big.txt", lines.join("\n") + "\n");
    const first = await readFile({ filepath: "big.txt" });
    expect(first).toMatch(
      /lines 1-\d+ of 60000.*output cut.*Continue with startLine=/s,
    );
    const last = await readFile({ filepath: "big.txt", startLine: 59_999 });
    expect(last).toContain('60000| const v60000 = "Привіт 60000";');
    expect(last).toContain("[lines 59999-60000 of 60000");
    await expect(edit("big.txt")).rejects.toThrow(/too large to be edited/);
  });

  it("every line is returned once when the parts are read one after the other", async () => {
    const lines = Array.from(
      { length: 3000 },
      (_, i) => `row ${i + 1} ${"x".repeat(i % 90)}`,
    );
    write("parts.txt", lines.join("\r\n"));
    const got: string[] = [];
    let next: number | undefined = 1;
    while (next) {
      const part = await readFile({ filepath: "parts.txt", startLine: next });
      const rows = part.split("\n").filter((l) => /^\s*\d+\| /.test(l));
      expect(Number(rows[0].split("|")[0])).toBe(next);
      got.push(...rows.map((l) => l.replace(/^\s*\d+\| /, "")));
      next =
        Number(/Continue with startLine=(\d+)/.exec(part)?.[1]) || undefined;
    }
    expect(got).toEqual(lines);
  });

  it("empty, without a last line break, and past its end", async () => {
    write("empty.txt", "");
    expect(await readFile({ filepath: "empty.txt" })).not.toMatch(
      /could not|error/i,
    );
    write("one.txt", "only");
    expect(await readFile({ filepath: "one.txt" })).toContain(
      "1| only\n[lines 1-1 of 1",
    );
    expect(await readFile({ filepath: "one.txt", startLine: 9 })).toContain(
      "has 1 lines; nothing in that range",
    );
    expect(
      await readFile({ filepath: "one.txt", startLine: 1, endLine: 50 }),
    ).toContain("[lines 1-1 of 1");
  });

  it("what could not be read is an error, not an empty file", async () => {
    write("locked.txt", "secret");
    fs.mkdirSync(path.join(dir, "folder"));
    expect(await readFile({ filepath: "folder" })).toContain(
      "is a folder. Use ls",
    );
    expect(await readFile({ filepath: "gone.txt" })).toContain(
      "does not exist",
    );
    if (process.getuid?.() !== 0) {
      fs.chmodSync(path.join(dir, "locked.txt"), 0);
      expect(await readFile({ filepath: "locked.txt" })).toContain(
        "could not be read",
      );
    }
    write("logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 13]));
    expect(await readFile({ filepath: "logo.png" })).toContain(
      "is not a text file",
    );
  });
});

describe("a file that would not come back as it was is not edited", () => {
  it("Latin-1 and UTF-16", async () => {
    write("latin.txt", Buffer.from("caf\xe9 b\n", "latin1"));
    await expect(edit("latin.txt")).rejects.toThrow(
      /not UTF-8.*Nothing was changed/,
    );
    write("utf16.txt", Buffer.from("\ufeffa b\n", "utf16le"));
    await expect(edit("utf16.txt")).rejects.toThrow(
      /not a text file|not UTF-8/,
    );
    write("utf8.txt", "café \uFFFD b\n"); // the character itself is allowed
    await expect(edit("utf8.txt")).resolves.toBeTruthy();
  });
});
