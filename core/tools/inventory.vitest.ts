/**
 * The list of all tools, made from the registry and the sources, and compared with inventory.json,
 * so that the list is what the extension does. After a change on purpose:
 *   UPDATE_INVENTORY=1 npx vitest run tools/inventory
 */
import { permissionOf } from "../capabilities/catalog";
import { ON_DEMAND } from "../util/toolBudget";
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, it } from "vitest";
import type { Tool } from "..";
import { BuiltInToolNames, CLIENT_TOOLS_IMPLS } from "./builtIn";
import { getBaseToolDefinitions, getConfigDependentToolDefinitions } from ".";
import { needsPlan } from "./approval/registry";
import { categoryOfTool } from "./category";
import { hasOwnLimit, LIMIT_MS } from "./running";

const ROOT = path.join(__dirname, "../..");
const FILE = path.join(__dirname, "inventory.json");
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), "utf8");
const filesIn = (dir: string, wanted: RegExp): string[] =>
  fs
    .readdirSync(path.join(ROOT, dir), { withFileTypes: true })
    .flatMap((e) =>
      e.name === "node_modules" || e.name === "file:"
        ? []
        : e.isDirectory()
          ? filesIn(`${dir}/${e.name}`, wanted)
          : wanted.test(e.name)
            ? [`${dir}/${e.name}`]
            : [],
    );

const keyOf = Object.fromEntries(
  Object.entries(BuiltInToolNames).map(([k, v]) => [v, k]),
);

/** `case BuiltInToolNames.X: … xImpl(` of a dispatcher, with the file the function comes from. */
function dispatched(file: string): Record<string, string> {
  const text = read(file);
  const from = new Map<string, string>();
  for (const m of text.matchAll(/import \{([^}]+)\} from "([^"]+)"/g))
    for (const name of m[1].split(","))
      from.set(
        name.trim(),
        path.posix.join(path.posix.dirname(file), m[2]) + ".ts",
      );
  const out: Record<string, string> = {};
  for (const m of text.matchAll(
    /((?:case BuiltInToolNames\.\w+:[^\n]*\n\s*)+)[\s\S]*?\b(\w+Impl)\(/g,
  ))
    for (const c of m[1].matchAll(/BuiltInToolNames\.(\w+)/g))
      out[(BuiltInToolNames as any)[c[1]]] =
        `${from.get(m[2]) ?? file} (${m[2]})`;
  return out;
}

const SUBJECT = ON_DEMAND;
/** What ends a call that does not end by itself; everything not named here has the common limit (running.ts). */
const LIMIT: Record<string, string> = {
  run_terminal_command: "10 min, then the process and all below it are ended",
  run_tests: "5 min, then the process and all below it are ended",
  run_checks: "5 min, then the process and all below it are ended",
  web_search: "10 s per request",
  fetch_url: "15 s per page",
  fetch_url_content: "per request",
  research: "60 s, 4 searches, 6 pages",
  db_connect: "10 s to connect",
  db_inspect: "the limit in the settings for each query (30 s)",
  db_query: "the limit in the settings (30 s, 200 rows)",
  db_write: "the limit in the settings (30 s), then all is taken back",
  db_project: "the limit in the settings for each query (30 s)",
  db_schematic: "the limit in the settings for each query (30 s)",
  db_find_config: "files up to 256 KB",
  db_use_config: "10 s to connect",
  api_request: "20 s, 2 MB",
  run_read_script: "30 s",
  run_workflow: "that of each step",
  data_table: "60 s per query",
  system_inspect: "6 s per program",
  git_inspect: "40 s per Git command",
  data_inspect: "5 min to read a file",
  data_query: "60 s",
  data_analyze: "60 s per query",
  data_chart: "60 s per query",
  data_export: "60 s per page of rows",
};

const params = {
  rules: [],
  enableExperimentalTools: true,
  isSignedIn: false,
  isRemote: false,
  modelName: undefined,
  ide: { getWorkspaceDirs: async () => [], readFile: async () => "" },
} as any;

async function inventory() {
  const base = getBaseToolDefinitions();
  const all: Tool[] = [
    ...base,
    ...(await getConfigDependentToolDefinitions(params)),
  ];
  const usual = new Set([
    ...base.map((t) => t.function.name),
    ...(
      await getConfigDependentToolDefinitions({
        ...params,
        enableExperimentalTools: false,
      })
    ).map((t) => t.function.name),
  ]);
  const definitions = filesIn("core/tools/definitions", /\.ts$/);
  const tests = [
    ...filesIn("core", /\.(vitest|test)\.ts$/),
    ...filesIn("gui/src", /\.test\.tsx?$/),
    ...filesIn("extensions/vscode/src", /\.vitest\.ts$/),
  ].filter((f) => !f.endsWith("tools/inventory.vitest.ts"));
  const texts = new Map([...definitions, ...tests].map((f) => [f, read(f)]));
  const core = dispatched("core/tools/callTool.ts");
  const client = dispatched("gui/src/util/clientTools/callClientTool.ts");

  const tools = all.map((t) => {
    const { name } = t.function;
    const key = keyOf[name];
    const inGui = (CLIENT_TOOLS_IMPLS as string[]).includes(name);
    const implementation = (inGui ? client : core)[name];
    const impl = /\((\w+)\)/.exec(implementation ?? "")?.[1];
    // by its name, its key or its function
    const names = new RegExp(
      `BuiltInToolNames\\.${key}\\b|\\bT\\.${key}\\b|["'\`]${name}["'\`]|\\b${impl}\\b`,
    );
    const git = name.startsWith("git_");
    return {
      name,
      category: categoryOfTool(name),
      permission: permissionOf(name),
      offered: SUBJECT.has(name)
        ? "when the task is about it, or after find_capabilities"
        : usual.has(name)
          ? name === BuiltInToolNames.GrepSearch
            ? "local workspaces"
            : "always"
          : "enableExperimentalTools",
      registration: "core/tools/index.ts",
      schema: definitions.find(
        (f) =>
          new RegExp(`(name: |\\()\\s*BuiltInToolNames\\.${key}\\b`).test(
            texts.get(f)!,
          ) ||
          (git && f.endsWith("/git.ts")),
      ),
      dispatcher: inGui
        ? "gui/src/util/clientTools/callClientTool.ts"
        : "core/tools/callTool.ts",
      implementation,
      required: t.function.parameters?.required ?? [],
      parameters: Object.keys(t.function.parameters?.properties ?? {}),
      access: t.readonly ? "read-only" : "changes something",
      approval: {
        byDefault: t.defaultToolPolicy === "allowedWithPermission",
        dependsOnArguments: !!t.evaluateToolCallPolicy,
        boundToPlan: needsPlan(name),
      },
      stop: /^run_/.test(name)
        ? "ends the process and all below it"
        : t.group && inGui
          ? "a diff stays for review; nothing further runs"
          : hasOwnLimit(name)
            ? "the request, the query or the program is ended"
            : "the call ends at once, with the processes below it",
      limit:
        LIMIT[name] ??
        (inGui
          ? "none: it is over with the diff"
          : hasOwnLimit(name)
            ? "none"
            : `${LIMIT_MS / 60_000} min${git ? ", 15 s per git process" : ""}`),
      result: "context items (text for the model), or an error with a reason",
      tests: tests.filter((f) => names.test(texts.get(f)!)).length,
    };
  });
  return { tools, dispatched: { ...core, ...client }, all };
}

/** Dispatched for the calls of old sessions; not offered to a model. */
const OLD_NAMES = ["search_web"];

it("what is offered can be called, what can be called is offered", async () => {
  const { tools, dispatched: known, all } = await inventory();
  const names = all.map((t) => t.function.name);
  expect(new Set(names).size).toBe(names.length);
  for (const t of tools) {
    expect(t.implementation, `${t.name} is dispatched`).toBeTruthy();
    expect(t.schema, `${t.name} has a definition`).toBeTruthy();
    expect(t.tests, `${t.name} is in a test`).toBeGreaterThan(0);
  }
  expect(Object.keys(known).filter((n) => !names.includes(n))).toEqual(
    OLD_NAMES,
  );
});

it("inventory.json is what the registry says", async () => {
  const { tools } = await inventory();
  // the number of tests changes with every phase and is no property of the tool
  const text = `${JSON.stringify(
    tools.map(({ tests: _, ...t }) => t),
    null,
    2,
  )}\n`;
  if (process.env.UPDATE_INVENTORY) {
    fs.writeFileSync(FILE, text);
    fs.writeFileSync(
      process.env.INVENTORY_TESTS ?? "/dev/null",
      tools.map((t) => `${t.name}\t${t.tests}`).join("\n"),
    );
  }
  expect(JSON.parse(fs.readFileSync(FILE, "utf8"))).toEqual(JSON.parse(text));
});
