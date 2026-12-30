import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { IDE, Tool, ToolCall, ToolExtras } from "../..";
import { BuiltInToolNames as T } from "../builtIn";
import { runTerminalCommandTool } from "../definitions/runTerminalCommand";
import { runChecksTool, runTestsTool } from "../definitions/verification";
import { cancelVerification } from "../implementations/verification";
import { checkCall, runCall } from "./boundary";
import {
  commandText,
  ExecutionPlan,
  maskSecrets,
  quoteArg,
  shownFolder,
} from "./plan";
import { Approval, dropPlan } from "./registry";
import { shellEffects } from "./shellEffects";

const dir = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "focal api-")),
);
const name = path.basename(dir);
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function project(files: Record<string, unknown>) {
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [file, content] of Object.entries(files)) {
    const p = path.join(dir, file);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(
      p,
      typeof content === "string" ? content : JSON.stringify(content),
    );
  }
}

let remoteName = "";
const ide = {
  getWorkspaceDirs: async () => [pathToFileURL(dir).toString()],
  getIdeInfo: async () => ({ remoteName }),
  listDir: async () =>
    fs
      .readdirSync(dir, { withFileTypes: true })
      .map((e) => [e.name, e.isDirectory() ? 2 : 1]),
  readFile: async (u: string) =>
    fs.readFileSync(path.join(dir, u.slice(u.lastIndexOf("/") + 1)), "utf8"),
} as unknown as IDE;

const extras = (toolCallId = "c1") =>
  ({
    ide,
    toolCallId,
    config: { selectedModelByRole: { chat: { contextLength: 32_000 } } },
    onPartialOutput: () => undefined,
  }) as unknown as ToolExtras;
const TOOLS: Record<string, Tool> = {
  [T.RunTests]: runTestsTool,
  [T.RunChecks]: runChecksTool,
  [T.RunTerminalCommand]: runTerminalCommandTool,
};
type Kind = ExecutionPlan["kind"];
const see = async <K extends Kind = "tests">(
  tool: string,
  args: object,
  id = "c1",
) =>
  (await checkCall(TOOLS[tool], args as any, ide, id))!.plan as Extract<
    ExecutionPlan,
    { kind: K }
  >;
const run = (
  tool: string,
  args: object,
  approval: Approval | undefined,
  id = "c1",
) => {
  const call = {
    id,
    type: "function",
    function: { name: tool, arguments: JSON.stringify(args) },
  } as ToolCall;
  return runCall(TOOLS[tool], call, extras(id), approval) as Promise<any>;
};

const SPEC = "src/v1/requests/__tests__/requests.e2e-spec.ts";
const JEST = { name: "focal-api", devDependencies: { jest: "29" } };

beforeEach(() => {
  remoteName = "";
  project({ "package.json": JEST });
});

describe("what is shown of a test run comes from the command that will run", () => {
  it("one file and a name with Jest", async () => {
    const { shown, run, title } = await see(T.RunTests, {
      files: [SPEC],
      name: "output field answer format",
    });
    expect(title).toBe("Run tests");
    expect(shown).toMatchObject({
      command: `npx jest ${SPEC} -t "output field answer format"`,
      runner: "Jest",
      scope: "One e2e test file, only tests that match the filter",
      targets: [SPEC],
      filter: "output field answer format",
      cwd: `${name}/`,
      project: "focal-api",
      effectsKnown: false,
      notes: [],
    });
    expect(run).toMatchObject({
      cmd: "npx",
      args: ["jest", SPEC, "-t", "output field answer format"],
      cwd: dir,
    });
  });

  it("a script of the project: its text, what npm runs around it, its config", async () => {
    project({
      "package.json": {
        ...JEST,
        dependencies: { typeorm: "1", pg: "8", express: "4" },
        scripts: {
          "pretest:e2e": "npm run db:reset",
          "test:e2e":
            "DB_PASSWORD=hunter22 TEST_TYPE=e2e jest --config test/jest-e2e.json --runInBand",
        },
      },
      "package-lock.json": "{}",
    });
    const { shown } = await see(T.RunTests, { files: [SPEC] });
    expect(shown.command).toBe(`npm run test:e2e -- ${SPEC}`);
    expect(shown.scripts).toEqual([
      { name: "pretest:e2e", text: "npm run db:reset", when: "before" },
      {
        name: "test:e2e",
        text: "DB_PASSWORD=••• TEST_TYPE=e2e jest --config test/jest-e2e.json --runInBand",
      },
    ]);
    expect(JSON.stringify(shown)).not.toContain("hunter22");
    expect(shown.config).toBe("test/jest-e2e.json");
    expect(shown.effects.join("\n")).toMatch(
      /database \(typeorm, pg\).*not known/,
    );
  });

  const scope = async (files: string[], more = {}) =>
    (await see(T.RunTests, { files, ...more })).shown;
  it("files, folders, the whole suite", async () => {
    project({ "package.json": { ...JEST, scripts: { test: "jest" } } });
    expect((await scope(["a.spec.ts"])).scope).toBe("One test file");
    expect((await scope(["a.spec.ts", "b.spec.ts"])).scope).toBe(
      "2 test files",
    );
    expect((await scope(["src/orders"])).scope).toBe("One folder");
    expect((await scope(["src/orders", "a.spec.ts"])).scope).toBe(
      "2 files and folders",
    );
    expect(await scope([])).toMatchObject({
      scope: "Full test suite",
      command: "npm run test",
      runner: "Jest",
    });
    expect((await scope([], { name: "adds" })).scope).toBe(
      "All test files, only tests that match the filter",
    );
  });

  it("the other runners", async () => {
    project({
      "package.json": { devDependencies: { vitest: "3" } },
      "vitest.config.ts": "",
    });
    expect(await scope(["a b.test.ts"])).toMatchObject({
      runner: "Vitest",
      command: 'npx vitest run "a b.test.ts"',
      config: "vitest.config.ts",
    });
    project({ "requirements.txt": "pytest\n" });
    expect(await scope(["tests/test_a.py"], { name: "adds" })).toMatchObject({
      runner: "pytest",
      command: "python -m pytest -q -x tests/test_a.py -k adds",
    });
    project({ "go.mod": "module x" });
    expect(await scope(["pkg/a/a_test.go"])).toMatchObject({
      runner: "go test",
      command: "go test ./pkg/a",
      scope: "One package",
      targets: ["./pkg/a"],
      notes: [expect.stringContaining("whole packages")],
    });
    project({ "Cargo.toml": "" });
    expect(await scope(["tests/a.rs"])).toMatchObject({
      runner: "cargo test",
      command: "cargo test",
      scope: "Full test suite",
      effects: ["Compiles the crate into target/"],
      notes: [expect.stringContaining("takes no files")],
    });
  });

  it("a script nobody knows: said so, and nothing is made up about it", async () => {
    project({ "package.json": { scripts: { test: "./run-everything.sh" } } });
    const { shown } = await see(T.RunTests, {
      files: ["a.spec.ts"],
      name: "adds",
    });
    expect(shown).toMatchObject({
      runner: 'Not recognised (script "test")',
      command: "npm run test -- a.spec.ts",
      effects: [],
      effectsKnown: false,
    });
    expect(shown.filter).toBeUndefined();
    expect(shown.config).toBeUndefined();
    expect(shown.notes[0]).toContain('"adds" is not used');
  });

  it("a filter that is not passed on is not shown as one", async () => {
    const { shown, run } = await see(T.RunTests, {
      files: [SPEC],
      name: 'x"; rm',
    });
    expect(shown.filter).toBeUndefined();
    expect(shown.notes[0]).toContain("is not used");
    expect(run).toMatchObject({ args: ["jest", SPEC] });
  });

  it("snapshots and coverage where the command says so", async () => {
    const effects = async (test: string) => {
      project({ "package.json": { ...JEST, scripts: { test } } });
      return (await scope([])).effects.join("\n");
    };
    expect(await effects("jest")).toContain("Writes no new snapshots");
    expect(await effects("jest -u")).toContain("Writes snapshots (-u)");
    expect(await effects("jest --ci=false")).not.toContain("snapshots");
    expect(await effects("jest --coverage")).toContain("coverage report");
  });

  it("what cannot run is said before the user is asked", async () => {
    project({ "readme.md": "" });
    await expect(see(T.RunTests, {})).rejects.toThrow("No test runner");
    project({ "package.json": JEST });
    await expect(see(T.RunTests, { files: ["../x"] })).rejects.toThrow(
      "Invalid path",
    );
    remoteName = "ssh-remote";
    await expect(see(T.RunTests, { files: [SPEC] })).rejects.toThrow("remote");
  });

  it("reading a log starts nothing", async () => {
    expect(await see(T.RunTests, { logId: "abc" })).toMatchObject({
      kind: "log",
      run: { by: "none" },
      shown: { effectsKnown: true },
    });
  });

  it("checks and shell commands", async () => {
    project({ "package.json": {}, "tsconfig.json": "{}" });
    expect(
      await see(T.RunChecks, { kind: "typecheck", files: ["a.ts"] }),
    ).toMatchObject({
      title: "Run type check",
      shown: {
        command: "npx tsc --noEmit",
        notes: [expect.stringContaining("all of the project")],
      },
    });
    const { title, shown, run } = await see(T.RunTerminalCommand, {
      command: "PGPASSWORD=hunter22 psql -c 'select 1' && rm -rf dist",
    });
    expect(title).toBe("Execute command");
    expect(shown).toMatchObject({
      command: "PGPASSWORD=••• psql -c 'select 1' && rm -rf dist",
      masked: 1,
      cwd: `${name}/`,
      effects: ["Works on a database (psql)", "Deletes files (rm)"],
      effectsKnown: false,
    });
    expect(run).toMatchObject({
      command: "PGPASSWORD=hunter22 psql -c 'select 1' && rm -rf dist",
    });
  });
});

describe("text of a command", () => {
  it.runIf(process.platform !== "win32")(
    "a shell reads it as exactly the arguments that are started",
    () => {
      const args = [
        "a b",
        "",
        "it's",
        'say "hi"',
        "$HOME",
        "`id`",
        "a\\b",
        "x;y",
        "*.ts",
        "--name=a b",
        "né → ü",
        "two\nlines",
        "!x",
        "#no",
        "~",
      ];
      const text = commandText("printf", ["%s\\0", ...args]);
      const out = execFileSync("sh", ["-c", text], { encoding: "utf8" });
      expect(out.split("\0").slice(0, -1)).toEqual(args);
    },
  );
  it("for Windows", () => {
    expect(quoteArg("C:\\a b\\", true)).toBe('"C:\\a b\\\\"');
    expect(quoteArg("src\\a.ts", true)).toBe("src\\a.ts");
    expect(quoteArg('say "hi"', true)).toBe('"say \\"hi\\""');
  });
  it("hides values, not names, and leaves the rest alone", () => {
    const m = (s: string) => maskSecrets(s).text;
    expect(m("API_KEY='a b' node x.js")).toBe("API_KEY=••• node x.js");
    expect(m("export TOKEN=abc && run")).toBe("export TOKEN=••• && run");
    expect(m("NODE_ENV=test CI=1 jest")).toBe("NODE_ENV=test CI=1 jest");
    expect(m("curl -H 'Authorization: Bearer abc.def' x")).toBe(
      "curl -H 'Authorization: Bearer •••' x",
    );
    expect(m("psql postgres://me:pw@host/db")).toBe(
      "psql postgres://me:•••@host/db",
    );
    expect(m("tool --password=pw --token abc --verbose")).toBe(
      "tool --password=••• --token ••• --verbose",
    );
    expect(m('A_KEY="$KEY" run')).toBe('A_KEY="$KEY" run');
    expect(m("awk -F= '{print $1}' a.txt")).toBe("awk -F= '{print $1}' a.txt");
    expect(maskSecrets("A=1 B=2 x").masked).toBe(2);
  });
  it("folders, also below the workspace and outside of it", () => {
    expect(shownFolder("/w/focal-api", "/w/focal-api")).toBe("focal-api/");
    expect(shownFolder("/w/mono/packages/a", "/w/mono/")).toBe(
      "mono/packages/a/",
    );
    expect(shownFolder("/w/mono-two", "/w/mono")).toBe("/w/mono-two/");
    expect(shownFolder("C:\\w\\app", "C:\\w\\app")).toBe("app/");
  });
  it("effects of shell commands only where the words leave no doubt", () => {
    expect(shellEffects("ls -la | wc -l")).toEqual({
      effects: [],
      known: true,
    });
    expect(shellEffects("git status")).toEqual({ effects: [], known: true });
    expect(shellEffects("./deploy.sh")).toEqual({ effects: [], known: false });
    expect(shellEffects("ls $(./x)").known).toBe(false);
    expect(shellEffects("echo hi > a.txt").effects).toEqual([
      "Writes a file (>)",
    ]);
    expect(shellEffects("git reset --hard && git push").effects).toEqual([
      "Discards local changes (git reset --hard)",
      "Sends commits to a remote (git push)",
    ]);
    expect(shellEffects("sudo rm x").effects).toEqual([
      "Runs with administrator rights (sudo)",
      "Deletes files (rm)",
    ]);
    // a word in a text is not a command
    expect(shellEffects('echo "rm -rf /"')).toEqual({
      effects: [],
      known: true,
    });
  });
});

describe("what was approved is what runs", () => {
  /** A project whose test script writes down how it was started. */
  const RECORD = `require("fs").appendFileSync("ran.txt", JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }) + "\\n");`;
  const real = (script = "node record.js") =>
    project({
      "package.json": {
        ...JEST,
        scripts: { "test:e2e": `${script} && echo jest` },
      },
      "package-lock.json": "{}",
      "record.js": RECORD,
    });
  const ran = () =>
    fs.existsSync(path.join(dir, "ran.txt"))
      ? fs
          .readFileSync(path.join(dir, "ran.txt"), "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l))
      : [];
  const shell = { command: "node record.js 'a b' && echo done" };
  beforeEach(() => real());

  it("runs the command that was shown, once", async () => {
    const plan = await see(T.RunTerminalCommand, shell);
    expect(ran()).toEqual([]); // nothing runs for a preview
    const [a, b] = await Promise.all([
      run(T.RunTerminalCommand, shell, { planId: plan.id }),
      run(T.RunTerminalCommand, shell, { planId: plan.id }),
    ]);
    expect(ran()).toEqual([{ args: ["a b"], cwd: dir }]);
    expect(a.contextItems[0].content).toContain("done");
    expect(b.errorMessage).toContain("used already");
  });

  it("the test command as well, with the text of the preview in the result", async () => {
    const args = { files: [SPEC] };
    const plan = await see(T.RunTests, args);
    const result = await run(T.RunTests, args, { planId: plan.id });
    expect(result.contextItems[0].testResult.command).toBe(plan.shown.command);
    expect(result.contextItems[0].testResult.cwd).toBe(
      plan.run.by === "argv" && plan.run.cwd,
    );
    expect(ran()).toHaveLength(1);
  });

  it("asks again when the script is another one by now, and runs that one after a new yes", async () => {
    const args = { files: [SPEC] };
    const plan = await see(T.RunTests, args);
    real("node record.js --wipe-database");
    const result = await run(T.RunTests, args, { planId: plan.id });
    expect(ran()).toEqual([]);
    expect(result.ask.shown.scripts[0].text).toContain("--wipe-database");
    expect(result.ask.id).not.toBe(plan.id);
    // the old approval stays void
    expect(
      (await run(T.RunTests, args, { planId: plan.id })).errorMessage,
    ).toBeTruthy();
    expect(ran()).toEqual([]);
    const again = await see(T.RunTests, args);
    await run(T.RunTests, args, { planId: again.id });
    expect(ran()).toEqual([{ args: ["--wipe-database"], cwd: dir }]);
  });

  it("does not run other arguments under the approval of these", async () => {
    const plan = await see(T.RunTerminalCommand, shell);
    const other = { command: "node record.js other" };
    const result = await run(T.RunTerminalCommand, other, { planId: plan.id });
    expect(result.ask.shown.command).toBe(other.command);
    expect(ran()).toEqual([]);
  });

  it("does not run without an approval, with an unknown one, one of another call, or a dropped one", async () => {
    expect(
      (await run(T.RunTerminalCommand, shell, undefined)).ask,
    ).toBeTruthy();
    // after a restart nothing is known of what was shown before it
    expect(
      (await run(T.RunTerminalCommand, shell, { planId: "from-before" })).ask,
    ).toBeTruthy();
    const plan = await see(T.RunTerminalCommand, shell, "c2");
    expect(
      (await run(T.RunTerminalCommand, shell, { planId: plan.id }, "c3"))
        .errorMessage,
    ).toContain("another call");
    const rejected = await see(T.RunTerminalCommand, shell, "c4");
    dropPlan("c4");
    expect(
      (await run(T.RunTerminalCommand, shell, { planId: rejected.id }, "c4"))
        .errorMessage,
    ).toBeTruthy();
    expect(ran()).toEqual([]);
  });

  it("a new preview of the same call makes the one before it void", async () => {
    const first = await see(T.RunTerminalCommand, shell);
    await see(T.RunTerminalCommand, shell);
    expect(
      (await run(T.RunTerminalCommand, shell, { planId: first.id })).ask,
    ).toBeTruthy();
    expect(ran()).toEqual([]);
  });

  it("nobody can change a plan after it was shown", async () => {
    const plan = (await see(T.RunTests, { files: [SPEC] })) as any;
    expect(() => (plan.run.args[0] = "x")).toThrow();
    expect(() => (plan.shown.command = "x")).toThrow();
  });

  it("a tool that is allowed without asking runs what it is at that moment", async () => {
    await run(T.RunTerminalCommand, shell, { auto: true });
    expect(ran()).toHaveLength(1);
  });

  it("can be stopped after it was approved", async () => {
    project({
      "package.json": {
        ...JEST,
        scripts: {
          "test:e2e": "node -e 'setInterval(() => {}, 1000)' && echo jest",
        },
      },
      "package-lock.json": "{}",
    });
    const args = { files: [SPEC] };
    const plan = await see(T.RunTests, args);
    const result = run(T.RunTests, args, { planId: plan.id });
    setTimeout(() => cancelVerification("c1"), 700);
    expect((await result).contextItems[0].testResult.status).toBe("cancelled");
  });
});
