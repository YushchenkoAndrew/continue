import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  cleanCommitMessage,
  stagedChanges,
  writeCommitMessage,
} from "./commitMessage";

let repo: string;
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: repo }).toString();
const write = (file: string, text: string) =>
  fs.writeFileSync(path.join(repo, file), text);
const ide = { getWorkspaceDirs: async () => [pathToFileURL(repo).toString()] };

const KEY = [
  "-----BEGIN RSA PRIVATE KEY-----",
  "MIIEpAIBAAKCAQEA7examplebody",
  "-----END RSA PRIVATE KEY-----",
].join("\n");

beforeAll(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "commit-msg-"));
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  write("a.ts", "export const a = 1;\n");
  write("notes.txt", "one\n");
  git("add", "-A");
  git("commit", "-qm", "init");
});
afterAll(() => fs.rmSync(repo, { recursive: true, force: true }));

describe("staged changes for a commit message", () => {
  it("is nothing when nothing is staged, even with edits in the work tree", async () => {
    write("a.ts", "export const a = 2; // not staged\n");
    expect(await stagedChanges(ide)).toBeUndefined();
  });

  it("holds the staged diff only, without secrets", async () => {
    write("a.ts", "export const a = 3;\n");
    write(".env", "TOKEN=abcdefgh12345678\n");
    write("fixture.ts", `export const key = \`\n${KEY}\n\`;\n`);
    git("add", "a.ts", ".env", "fixture.ts");
    write("a.ts", "export const a = 4; // changed after staging\n");
    write("notes.txt", "unstaged words\n");

    const text = (await stagedChanges(ide))!;
    expect(text).toContain("+export const a = 3;");
    expect(text).not.toContain("changed after staging");
    expect(text).not.toContain("unstaged words");
    expect(text).not.toContain("abcdefgh12345678");
    expect(text).toContain("[REDACTED PRIVATE KEY]");
    expect(text).not.toContain("MIIEpAIBAAKCAQEA7examplebody");
  });

  it("asks the model and never writes to the repository", async () => {
    const before = git("log", "--oneline") + git("diff", "--cached");
    const streamChat = vi.fn(async function* () {
      yield { role: "thinking", content: "hmm" } as const;
      yield { role: "assistant", content: "```\nfeat: bump a." } as const;
      yield { role: "assistant", content: "\n```" } as const;
    });
    const message = await writeCommitMessage(
      { streamChat, contextLength: 4096 } as any,
      (await stagedChanges(ide))!,
      "short",
      new AbortController().signal,
    );
    expect(message).toBe("feat: bump a");
    expect(git("log", "--oneline") + git("diff", "--cached")).toBe(before);
  });
});

describe("cleaning the reply", () => {
  it.each([
    ['"fix: a thing"', "fix: a thing"],
    ["<think>long</think>\nfix: a thing\n\nbody", "fix: a thing"],
    ["Here is the commit message:\nfix: a thing", "fix: a thing"],
  ])("%s", (reply, subject) => {
    expect(cleanCommitMessage(reply, "short")).toBe(subject);
  });

  it("keeps the body in the detailed form", () => {
    expect(cleanCommitMessage("feat: x.\n\n- one\n- two\n", "detailed")).toBe(
      "feat: x\n\n- one\n- two",
    );
  });
});
