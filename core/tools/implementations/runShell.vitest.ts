import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { ContextItem } from "../..";
import { renderContextItems } from "../../util/messageContent";
import { killTerminalProcess } from "../../util/processTerminalStates";
import { runCall } from "../approval/boundary";
import { runTestsTool } from "../definitions";
import { runTerminalCommandImpl } from "./runTerminalCommand";

/** Real commands: what comes back of them, and that nothing of them is left after Stop. */

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shell-")));
const MARK = `mark${process.pid}`;
const ide: any = {
  getWorkspaceDirs: async () => [pathToFileURL(dir).href],
  getIdeInfo: async () => ({ remoteName: "local" }),
};
let n = 0;
let partial: ContextItem[][] = [];
const start = (command: string, more: object = {}, args: object = {}) => {
  const toolCallId = `shell-${++n}`;
  partial = [];
  const done = runTerminalCommandImpl({ command, ...args }, {
    ide,
    toolCallId,
    onPartialOutput: (p: any) => partial.push(p.contextItems),
    ...more,
  } as any) as Promise<(ContextItem & { status?: string })[]>;
  return { toolCallId, done };
};
/** What the model gets. */
const run = async (command: string, more?: object) => {
  const items = await start(command, more).done;
  return { text: renderContextItems(items), status: items[0].status };
};
/** Processes with the mark in their command line. */
const left = () => {
  try {
    return execFileSync("pgrep", ["-f", `${MARK}[ ]*$`], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: () => boolean, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50))
    if (what()) return true;
  return false;
};
/** A process that ignores being asked, with the mark. */
const stubborn = `node -e 'process.on("SIGTERM",()=>{});setInterval(()=>{},1e3)' ${MARK}`;

afterEach(() => {
  for (const pid of left())
    try {
      process.kill(Number(pid), "SIGKILL");
    } catch {
      // gone
    }
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe.skipIf(process.platform === "win32")("what comes back", () => {
  it.each([[undefined], [{ onPartialOutput: undefined }]])(
    "the model learns how it ended, also when nothing was printed (%j)",
    async (more) => {
      expect((await run("exit 3", more)).text).toMatch(/exit code 3/);
      const ok = await run("true", more);
      expect(ok.text).toMatch(/exit code 0/);
      expect(ok.text).toMatch(/printed nothing/);
      const fail = await run("echo out; echo err >&2; exit 1", more);
      expect(fail.text).toMatch(/out/);
      expect(fail.text).toMatch(/err/);
      expect(fail.text).toMatch(/exit code 1/);
      expect(fail.status).toBe("Command failed with exit code 1");
      expect((await run("no-such-program-x", more)).text).toMatch(
        /exit code 127/,
      );
    },
  );

  it("ended by a signal is not completed", async () => {
    const r = await run("kill -9 $$");
    expect(r.status).toMatch(/SIGKILL/);
    expect(r.text).toMatch(/SIGKILL/);
    expect(r.status).not.toMatch(/completed/);
  });

  it("both streams, whole characters, no last line break", async () => {
    const write = `node -e 'const b=Buffer.from("їжак🦔");for(const x of b)process.stdout.write(Buffer.from([x]));process.stderr.write("E")'`;
    const r = await run(write);
    expect(r.text).toContain("їжак🦔");
    expect(r.text).not.toContain("\uFFFD");
    expect(r.text).toContain("E");
  });

  it("very much output: bounded, its beginning and its end, and said to be cut", async () => {
    const r = await run(
      `node -e 'for(let i=0;i<400000;i++)console.log("line "+i)'`,
    );
    expect(r.text.length).toBeLessThan(2_200_000);
    expect(r.text).toContain("line 0\n");
    expect(r.text).toContain("line 399999");
    expect(r.text).toMatch(/characters left out here/);
    expect(partial.length).toBeLessThan(200);
  }, 30_000);

  it("a command that asks for input gets none, instead of waiting for it", async () => {
    const r = await run('read answer; echo "got [$answer]"');
    expect(r.text).toContain("got []");
  });

  it("the arguments and the folder are the ones of the command", async () => {
    fs.mkdirSync(path.join(dir, "my dir"), { recursive: true });
    const r = await run(
      `cd "my dir" && pwd && printf '%s|' "a b" 'c$HOME' "Привіт"`,
    );
    expect(r.text).toContain(path.join(dir, "my dir"));
    expect(r.text).toContain("a b|c$HOME|Привіт|");
  });

  it("behind a pipe the exit code is that of the last command, and that is said", async () => {
    expect((await run("false | cat")).text).toMatch(
      /exit code 0 of the last command in the pipe/,
    );
    expect((await run("echo 'a | b' || true")).text).not.toMatch(/pipe/);
  });

  it("something it leaves behind does not keep it from ending", async () => {
    const began = Date.now();
    const r = await run(`(sleep 30; echo ${MARK}) & echo started`);
    expect(Date.now() - began).toBeLessThan(8000);
    expect(r.text).toContain("started");
    expect(r.text).toMatch(/still running/);
  }, 15_000);
});

describe.skipIf(process.platform !== "linux")("Stop ends all of it", () => {
  it.each([
    ["a child", stubborn],
    [
      "a grandchild",
      `bash -c "bash -c \\"${stubborn.replace(/"/g, '\\\\\\"')}; true\\"; true"; true`,
    ],
    ["one in the background", `${stubborn} & wait`],
    [
      "one that closed its streams",
      `${stubborn} >/dev/null 2>&1 </dev/null & wait`,
    ],
    ["one of a session of its own", `setsid ${stubborn}; true`],
  ])(
    "%s that ignores SIGTERM",
    async (_, command) => {
      const { toolCallId, done } = start(command);
      expect(await until(() => left().length > 0)).toBe(true);
      const beside = execFileSync(
        "bash",
        ["-c", "sleep 20 >/dev/null 2>&1 & echo $!"],
        { encoding: "utf8" },
      ).trim();
      await killTerminalProcess(toolCallId);
      const [item] = await done;
      expect(item.status).toMatch(/cancelled/i);
      expect(await until(() => left().length === 0), "nothing is left").toBe(
        true,
      );
      // what does not belong to it goes on
      expect(() => process.kill(Number(beside), 0)).not.toThrow();
      process.kill(Number(beside), "SIGKILL");
    },
    20_000,
  );
});

describe.skipIf(process.platform !== "linux")(
  "a test run that leaves a server",
  () => {
    it("has its result at once, and nothing is left", async () => {
      fs.writeFileSync(
        path.join(dir, "package.json"),
        '{"name":"x","scripts":{"test":"node leave.js"}}',
      );
      fs.writeFileSync(
        path.join(dir, "leave.js"),
        `require("child_process").spawn(process.execPath, ["-e", "setInterval(()=>{},1e3)", "${MARK}"], { stdio: "inherit" }).unref(); console.log("Test Suites: 1 passed, 1 total\\nTests:       2 passed, 2 total"); process.exit(0);`,
      );
      const began = Date.now();
      const r: any = await runCall(
        runTestsTool,
        {
          id: "t",
          type: "function",
          function: { name: "run_tests", arguments: "{}" },
        },
        {
          ide,
          toolCallId: "t",
          tool: runTestsTool,
          config: { selectedModelByRole: { chat: { contextLength: 32768 } } },
        } as any,
        { auto: true },
      );
      expect(r.contextItems[0].testResult).toMatchObject({
        status: "passed",
        exitCode: 0,
      });
      expect(Date.now() - began).toBeLessThan(10_000);
      expect(await until(() => left().length === 0)).toBe(true);
    }, 20_000);
  },
);
