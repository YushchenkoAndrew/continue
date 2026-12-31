import { beforeAll, describe, expect, it } from "vitest";
import type { Tool } from "..";
import { ContinueError, ContinueErrorReason } from "../util/errors";
import { getBaseToolDefinitions, getConfigDependentToolDefinitions } from ".";
import { BUILT_IN_GROUP_NAME, CLIENT_TOOLS_IMPLS } from "./builtIn";
import { callBuiltInTool, callTool } from "./callTool";
import { checkCall, runCall } from "./approval/boundary";
import { checkArgs, settleArgs } from "./toolArgs";

/** Every tool of the registry, not a list kept by hand. */
let tools: Tool[] = [];
beforeAll(async () => {
  tools = [
    ...getBaseToolDefinitions(),
    ...(await getConfigDependentToolDefinitions({
      rules: [],
      enableExperimentalTools: true,
      isRemote: false,
      ide: {
        getWorkspaceDirs: async () => [],
        fileExists: async () => false,
        listDir: async () => [],
      },
    } as any)),
  ] as Tool[];
});
const tool = (name: string) => tools.find((t) => t.function.name === name)!;
const check = (name: string, args: unknown) => checkArgs(tool(name), args);
/** Reaching anything of the outside means that a call which is not valid was started. */
const untouched = new Proxy(
  {},
  {
    get: (_, key) => {
      throw new Error(`touched ${String(key)}`);
    },
  },
) as any;

const VALUE: Record<string, unknown> = {
  string: "x",
  number: 1,
  boolean: true,
  array: [],
  object: {},
};
const WRONG: Record<string, unknown[]> = {
  string: [[1], { a: 1 }],
  number: ["abc", 1.5, [1], {}, "3 lines", NaN],
  boolean: ["maybe", 1, []],
};

describe("every registered tool", () => {
  it("has a name of its own, a schema that names its required arguments, and something that runs it", async () => {
    const names = tools.map((t) => t.function.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.length).toBeGreaterThan(50);
    for (const t of tools) {
      const { name, parameters, description } = t.function;
      expect(description, name).toBeTruthy();
      expect(t.group, name).toBe(BUILT_IN_GROUP_NAME);
      expect(parameters?.type, name).toBe("object");
      const props = parameters!.properties ?? {};
      for (const r of parameters!.required ?? [])
        expect(props, `${name}.${r}`).toHaveProperty(r);
      for (const [arg, s] of Object.entries(props) as [string, any][]) {
        expect(
          ["string", "number", "boolean", "array", "object"],
          `${name}.${arg}`,
        ).toEqual(expect.arrayContaining([s.type].flat()));
        if (s.type === "array")
          expect(s.items?.type, `${name}.${arg} items`).toBeTruthy();
        if (s.enum) expect(Array.isArray(s.enum), `${name}.${arg}`).toBe(true);
      }
      if (CLIENT_TOOLS_IMPLS.includes(name as any)) continue;
      const e = await callBuiltInTool(name, {}, untouched).then(
        () => "",
        (x) => String(x),
      );
      expect(e, name).not.toContain("not found");
    }
  });

  it("refuses a call without a required argument, or with one of the wrong type, by its name and before anything happens", async () => {
    for (const t of tools) {
      const { name, parameters } = t.function;
      const props = (parameters!.properties ?? {}) as Record<string, any>;
      const required: string[] = parameters!.required ?? [];
      const good = Object.fromEntries(
        required.map((r) => [r, props[r].enum?.[0] ?? VALUE[props[r].type]]),
      );
      const bad: [string, object][] = [];
      for (const r of required) {
        const { [r]: _, ...rest } = good;
        bad.push([r, rest], [r, { ...good, [r]: null }]);
      }
      for (const [arg, s] of Object.entries(props)) {
        for (const w of WRONG[s.type] ?? [])
          bad.push([arg, { ...good, [arg]: w }]);
        if (s.enum) bad.push([arg, { ...good, [arg]: "no such value" }]);
      }
      for (const [arg, args] of bad) {
        // an edit without its list has a message of its own
        if (name === "multi_edit" && arg === "edits") continue;
        if (name === "apply_patch") continue;
        const what = `${name} ${JSON.stringify(args)}`;
        const checked = await checkCall(t, args as any, untouched).then(
          () => undefined,
          (e) => e,
        );
        expect(checked, what).toBeInstanceOf(ContinueError);
        expect(checked.message, what).toContain(arg);
        expect(checked.message, what).not.toMatch(
          /Cannot read|not a function|touched/,
        );
        if (CLIENT_TOOLS_IMPLS.includes(name as any)) continue;
        const ran = await runCall(
          t,
          {
            id: "c",
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          },
          { ide: untouched, tool: t } as any,
          { auto: true },
        );
        // NaN has no JSON
        if (!JSON.stringify(args).includes(":null") || required.includes(arg))
          expect((ran as any).errorMessage, what).toContain(arg);
      }
    }
  });

  it("never starts with arguments that cannot be read", async () => {
    for (const t of tools) {
      const { name } = t.function;
      if (CLIENT_TOOLS_IMPLS.includes(name as any)) continue;
      for (const raw of ['{"filepath": "a', "{", "[1]", '"x"', "7", "{} {}"]) {
        const r: any = await runCall(
          t,
          { id: "c", type: "function", function: { name, arguments: raw } },
          { ide: untouched, tool: t } as any,
          { auto: true },
        );
        expect(r.errorMessage, `${name} ${raw}`).toMatch(
          /not valid JSON|must be an object/,
        );
        expect(r.contextItems).toEqual([]);
      }
    }
  });
});

describe("what a value can only mean is taken, the rest is refused", () => {
  it.each<[string, object, object]>([
    [
      "read_file",
      { path: "a.ts", start_line: "3" },
      { filepath: "a.ts", startLine: 3 },
    ],
    ["read_file", { filepath: "a.ts", endLine: null }, { filepath: "a.ts" }],
    ["git_show", { rev: 1234567 }, { rev: "1234567" }],
    [
      "git_log",
      { all_branches: "True", limit: "5" },
      { all_branches: true, limit: 5 },
    ],
    ["find_tests", { files: "a.ts" }, { files: ["a.ts"] }],
    ["find_tests", { files: '["a.ts","b.ts"]' }, { files: ["a.ts", "b.ts"] }],
    ["run_checks", { kind: "Lint" }, { kind: "lint" }],
    [
      "replace_lines",
      { file: "a", start_line: 1, end_line: "2", text: "" },
      { filepath: "a", startLine: 1, endLine: 2, newText: "" },
    ],
    [
      "create_new_file",
      { filepath: "a.json", contents: { a: 1 } },
      { filepath: "a.json", contents: '{\n  "a": 1\n}\n' },
    ],
    ["ls", { path: "src", explanation: "to look" }, { dirPath: "src" }],
  ])("%s %j", (name, given, args) => {
    expect(check(name, given)).toEqual({ args, ignored: [] });
    // the chat sees the same
    expect(settleArgs(tool(name), name, given)).toEqual(args);
  });

  it.each<[string, object, RegExp]>([
    [
      "replace_lines",
      { filepath: "a", startLine: 1, endLine: 2, newText: ["x"] },
      /`newText` must be text/,
    ],
    ["replace_lines", { filepath: "a", startLine: 1, endLine: 2 }, /newText/],
    [
      "create_new_file",
      { filepath: "a.ts", contents: { a: 1 } },
      /`contents` must be text/,
    ],
    [
      "run_terminal_command",
      { command: ["npm", "test"] },
      /`command` must be text/,
    ],
    [
      "run_terminal_command",
      { command: "ls", cwd: "api" },
      /no argument `cwd`.*cd <folder>/,
    ],
    ["run_tests", { files: ["a"], watch: true }, /no argument `watch`/],
    [
      "multi_edit",
      { filepath: "a", edits: [], dryRun: true },
      /no argument `dryRun`/,
    ],
  ])("%s %j", (name, given, message) => {
    expect(() => check(name, given)).toThrow(message);
    try {
      check(name, given);
    } catch (e: any) {
      expect(e.reason).toBe(ContinueErrorReason.InvalidArguments);
    }
  });

  it("an option a reading tool does not have is named next to the result", async () => {
    const t = tool("read_file");
    const ide: any = {
      getWorkspaceDirs: async () => ["file:///w"],
      fileExists: async (u: string) => u === "file:///w/a.ts",
      readFile: async () => "one\n",
      getFileStats: async () => ({}),
    };
    const r = await callTool(
      t,
      {
        id: "c",
        type: "function",
        function: {
          name: "read_file",
          arguments: '{"filepath":"a.ts","encoding":"latin1"}',
        },
      },
      { ide, tool: t, config: { selectedModelByRole: {} } } as any,
    );
    expect(r.errorMessage).toBeUndefined();
    expect(r.contextItems.at(-1)!.content).toMatch(
      /no argument `encoding`.*does not take it into account/,
    );
  });
});

it("the tools that look into something take the names that models use for it", () => {
  const tool = (name: string) =>
    getBaseToolDefinitions().find((t) => t.function.name === name)!;
  const args = (name: string, given: Record<string, unknown>) =>
    checkArgs(tool(name), given).args;
  expect(args("system_inspect", { what: "ports", port: 3000 })).toEqual({
    what: "ports",
    ports: [3000],
  });
  expect(args("db_project", { what: "table", model: "Order" })).toEqual({
    what: "table",
    table: "Order",
  });
  expect(args("test_inspect", { what: "error", error: "x" })).toEqual({
    what: "error",
    text: "x",
  });
  expect(() => args("system_inspect", { what: "everything" })).toThrow(/what/);
});
