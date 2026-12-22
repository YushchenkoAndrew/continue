import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  makeSaltProvider,
  readPathMode,
  sanitizeForLocalLog,
} from "./devDataSanitize";

const off = { paths: "off" as const, salt: () => "s" };
const hash = { paths: "hash" as const, salt: () => "s" };

describe("readPathMode", () => {
  it("defaults to off and accepts hash and full", () => {
    expect(readPathMode({})).toBe("off");
    expect(readPathMode({ CONTINUE_DEV_DATA_PATHS: "garbage" })).toBe("off");
    expect(readPathMode({ CONTINUE_DEV_DATA_PATHS: " HASH " })).toBe("hash");
    expect(readPathMode({ CONTINUE_DEV_DATA_PATHS: "full" })).toBe("full");
  });
});

describe("sanitizeForLocalLog", () => {
  it("reduces path fields to the extension and drops the repository", () => {
    const out = sanitizeForLocalLog(
      {
        filepath: "/home/alice/proj/src/a.ts",
        fileUri: "file:///home/alice/proj/b.py",
        workspaceDirUri: "file:///home/alice/proj",
        gitRepo: "git@github.com:alice/proj.git",
        accepted: true,
        time: 12,
      },
      off,
    );
    expect(out).toEqual({
      filepath: "*.ts",
      fileUri: "*.py",
      workspaceDirUri: "*",
      gitRepo: "",
      accepted: true,
      time: 12,
    });
  });

  it("handles Windows and UNC paths and ~", () => {
    const out = sanitizeForLocalLog(
      {
        a: "C:\\Users\\alice\\proj\\x.cs",
        b: "\\\\server\\share\\y.txt",
        c: "~/proj/z.rs",
      },
      off,
    );
    expect(out).toEqual({ a: "*.cs", b: "*.txt", c: "*.rs" });
  });

  it("catches a path in a field it does not know, including nested ones", () => {
    const out = sanitizeForLocalLog(
      {
        rules: ["/home/alice/.continue/rules/team.md", "plain-rule"],
        extra: { where: "/var/lib/alice/data.json" },
      },
      off,
    );
    expect(JSON.stringify(out)).not.toContain("alice");
    expect(out.rules[1]).toBe("plain-rule");
  });

  it("leaves ordinary strings, numbers and multi-line text alone", () => {
    const data = {
      modelName: "gpt-4",
      modelTitle: "My / model",
      command: "/help",
      text: "/not/a\npath because it has two lines",
      n: 3,
    };
    expect(sanitizeForLocalLog(data, off)).toEqual({
      ...data,
      text: data.text,
    });
  });

  it("hash mode is stable, salted, keeps the extension and hides the path", () => {
    const a = sanitizeForLocalLog({ filepath: "/home/alice/a.ts" }, hash);
    const b = sanitizeForLocalLog({ filepath: "/home/alice/a.ts" }, hash);
    const c = sanitizeForLocalLog({ filepath: "/home/alice/b.ts" }, hash);
    const d = sanitizeForLocalLog(
      { filepath: "/home/alice/a.ts" },
      { paths: "hash", salt: () => "other" },
    );
    expect(a.filepath).toMatch(/^[0-9a-f]{12}\.ts$/);
    expect(a).toEqual(b);
    expect(a.filepath).not.toBe(c.filepath);
    expect(a.filepath).not.toBe(d.filepath);
  });

  it("blanks the user token and does not modify its input", () => {
    const input = { userId: "tok-123", filepath: "/a/b.ts" };
    const out = sanitizeForLocalLog(input, off);
    expect(out.userId).toBe("");
    expect(input).toEqual({ userId: "tok-123", filepath: "/a/b.ts" });
  });
});

describe("makeSaltProvider", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "salt-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("creates a private random salt once and reuses it", () => {
    const first = makeSaltProvider(() => dir)();
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    expect(makeSaltProvider(() => dir)()).toBe(first);
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(dir, ".path_salt")).mode & 0o777).toBe(
        0o600,
      );
    }
  });

  it("still returns a salt when the directory cannot be written", () => {
    const salt = makeSaltProvider(() => path.join(dir, "missing", "deeper"))();
    expect(salt).toMatch(/^[0-9a-f]{32}$/);
  });
});
