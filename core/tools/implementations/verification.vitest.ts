import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContextItem } from "../..";
import { walkDirCache } from "../../indexing/walkDir";
import FileSystemIde from "../../util/filesystem";
import {
  cancelVerification,
  rawTestOutput,
  runTestsImpl,
} from "./verification";

/** Real processes, started by the tool itself. */
let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "run-tests-")));
  walkDirCache.invalidate();
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const write = (files: Record<string, string>) => {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.join(dir, path.dirname(name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
};
const run = async (
  args: object,
  more: {
    toolCallId?: string;
    onPartialOutput?: (p: { contextItems: ContextItem[] }) => void;
  } = {},
) => {
  const ide = new FileSystemIde(pathToFileURL(dir).toString());
  ide.getIdeInfo = async () => ({ remoteName: "local" }) as any;
  const [item] = await runTestsImpl(args, {
    ide,
    config: { selectedModelByRole: { chat: { contextLength: 32768 } } },
    ...more,
  } as any);
  return { item, result: item.testResult! };
};
/** Not one that has ended and only waits to be collected by its parent. */
const runs = (pid: number) => {
  try {
    process.kill(pid, 0);
    if (process.platform !== "linux") return true;
    return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false; // no such process
  }
};
const script = (body: string) =>
  write({
    "package.json": JSON.stringify({ scripts: { test: "node run.js jest" } }),
    "run.js": body,
  });

it("a runner that is not installed is not downloaded, and that is what is said", async () => {
  write({
    "package.json": JSON.stringify({ devDependencies: { jest: "*" } }),
    "src/a.test.js": "it('one', () => {});\n",
    // what npx does when it may not install: see npm_config_yes in showCommand.ts
    "bin/npx": `#!/bin/sh\n[ "$npm_config_yes" = false ] || { echo "downloaded it"; exit 0; }\necho 'npm error npx canceled due to missing packages and no YES option: ["jest@30.2.0"]' >&2\nexit 1\n`,
  });
  fs.chmodSync(path.join(dir, "bin/npx"), 0o755);
  vi.stubEnv("PATH", `${path.join(dir, "bin")}:${process.env.PATH}`);
  try {
    const { item, result } = await run({ files: ["src/a.test.js"] });
    expect(item.content).toContain(
      "jest is not installed in this project, so nothing was run",
    );
    expect(result.status).not.toBe("passed");
  } finally {
    vi.unstubAllEnvs();
  }
});

describe("a real test runner", () => {
  const project = (runner: string, more = {}) => {
    write({
      "package.json": JSON.stringify({
        devDependencies: { [runner]: "*" },
        ...more,
      }),
      "src/a.test.js": `${runner === "vitest" ? "import { it, expect } from 'vitest';\n" : ""}it('one', () => { expect(1).toBe(1); });\nit('two', () => { console.log('LOGGED'); expect('is').toBe('should'); });\n`,
    });
    fs.symlinkSync(
      path.resolve("node_modules"),
      path.join(dir, "node_modules"),
    );
  };
  it.each(["vitest", "jest"])(
    "%s: exit code, counts and the failed test, from one run",
    async (runner) => {
      project(runner);
      const { item, result } = await run({ files: ["src/a.test.js"] });
      expect(result).toMatchObject({
        status: "failed",
        exitCode: 1,
        runner,
        cwd: dir,
        counts: { total: 2, passed: 1, failed: 1, skipped: 0 },
        parser: { completeness: "complete" },
      });
      expect(result.failures[0]).toMatchObject({
        file: "src/a.test.js",
        name: "two",
        location: { file: "src/a.test.js" },
      });
      expect(item.content).toContain("FAILED (exit 1)");
      expect(item.content).toContain("Tests: 1 failed, 1 passed, 2 total");
      expect(item.content).not.toContain("LOGGED");
      expect(rawTestOutput(result.logId!)).toContain("LOGGED");
      // only one test, by its name
      const one = await run({ files: ["src/a.test.js"], name: "one" });
      expect(one.result).toMatchObject({ status: "passed", exitCode: 0 });
    },
    60_000,
  );
});

describe("any script", () => {
  it("the raw output is as it was printed; the model reads it without colours", async () => {
    script(
      "process.stdout.write('\\u001b[31mred\\u001b[0m é\\n'); process.exitCode = 3;",
    );
    const { item, result } = await run({});
    expect(result).toMatchObject({ status: "failed", exitCode: 3 });
    expect(rawTestOutput(result.logId!)).toContain("\u001b[31mred\u001b[0m é");
    const log = await run({ logId: result.logId });
    expect(log.item.content).toContain("red é");
    expect(log.item.content).not.toContain("\u001b");
    expect(item.content).toMatch(/logId="\w+"/);
  });

  it("a long log stays out of what the model gets", async () => {
    script(
      "for (let i = 0; i < 60000; i++) console.log('noise line number ' + i);\nconsole.error('Test Suites: 1 passed, 1 total\\nTests:       4 passed, 4 total');",
    );
    const { item, result } = await run({});
    expect(result.counts.total).toBe(4);
    expect(result.status).toBe("passed");
    expect(item.content.length).toBeLessThan(300);
    expect(JSON.stringify(result).length).toBeLessThan(6000);
    expect(rawTestOutput(result.logId!)!.length).toBeGreaterThan(1_000_000);
  });

  it("shows how it goes on, and ends when it is stopped, with what it has started", async () => {
    // a child, one below it, and one that leaves the group; each writes down its id
    write({
      "tree.js": `
        const { spawn } = require("child_process"), fs = require("fs");
        const role = process.argv[2];
        fs.appendFileSync(__dirname + "/pids", process.pid + "\\n");
        const go = (r, o) => spawn(process.execPath, [__filename, r], o);
        if (role === "child") {
          go("below", { stdio: "inherit" });
          go("apart", { stdio: "ignore", detached: true }).unref();
        }
        setInterval(() => {}, 1000);`,
    });
    script(
      `require("fs").appendFileSync("pids", process.pid + "\\n"); require("child_process").spawn(process.execPath, ["tree.js", "child"], { stdio: "inherit" }); setInterval(() => { if (require("fs").readFileSync("pids", "utf8").trim().split("\\n").length === 4) console.log("begins"); }, 100);`,
    );
    const seen: ContextItem[] = [];
    const started = Date.now();
    const { result } = await run(
      {},
      {
        toolCallId: "call-1",
        onPartialOutput: ({ contextItems }) => {
          seen.push(contextItems[0]);
          if (contextItems[0].testResult!.stdout.includes("begins"))
            cancelVerification("call-1");
        },
      },
    );
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(seen[0].testResult!.status).toBe("running");
    expect(seen.every((s) => s.content === "")).toBe(true);
    expect(result.status).toBe("cancelled");
    const pids = fs.readFileSync(path.join(dir, "pids"), "utf8").trim();
    expect(pids.split("\n")).toHaveLength(4);
    await vi.waitFor(() => {
      for (const pid of pids.split("\n"))
        expect(runs(Number(pid)), pid).toBe(false);
    });
    cancelVerification("call-1"); // nothing there any more
  }, 30_000);

  it("two at once have results of their own", async () => {
    script("console.log('A'); process.exitCode = 1;");
    const [a, b] = await Promise.all([
      run({}, { toolCallId: "a" }),
      run({}, { toolCallId: "b" }),
    ]);
    expect(a.result.logId).not.toBe(b.result.logId);
    expect(rawTestOutput("none")).toBeUndefined();
  });
});
