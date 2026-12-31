/**
 * Checks a custom tool before anybody is asked to approve it: what it defines, what it uses against
 * what it asks for, and its tests. The tests run the real script in the real sandbox, but nothing
 * it calls is real: files, answers of servers, programs and tools come from the test case.
 */
import { type FakeCase, fakeHost } from "./fakeHost";
import { type Definition, understandScript } from "../tools/custom/manager";
import { describePermission } from "../tools/custom/permissions";
import { runScript } from "../tools/custom/sandbox/sandbox";
import { checkArguments } from "../tools/custom/schema";
import type { Permission } from "../tools/custom/types";
import type { Check, Files } from "./types";

export const TOOL_FILE = "index.js";
export const TESTS_FILE = "tests.json";
const MAX_TESTS = 10;
const TEST_MS = 5000;

/** Members of `context` and the permission each needs. */
const API: Record<string, string | undefined> = {
  readFile: "read",
  listFiles: "read",
  fileExists: "read",
  currentFile: "read",
  writeFile: "write",
  fetch: "network",
  run: "run",
  env: "env",
  callTool: "tool",
  log: undefined,
  sleep: undefined,
  workspace: undefined,
  taskId: undefined,
  apiVersion: undefined,
};

/** The code without comments and texts, as good as that goes without a parser. */
const bare = (code: string) =>
  code
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1 ")
    .replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, '""');

/** What the text of a script shows about what it uses. */
export function inspectCode(
  code: string,
  permissions: Permission[],
): { wrong: string[]; worth: string[] } {
  const text = bare(code);
  const wrong: string[] = [];
  const worth: string[] = [];
  if (/\brequire\s*\(|^[ \t]*import\s|\bimport\s*\(/m.test(text))
    wrong.push(
      "it imports a module; a tool is one file without dependencies and gets everything from context",
    );
  if (/\beval\s*\(|\bnew\s+Function\s*\(|\bFunction\s*\(/.test(text))
    wrong.push("it builds code while it runs (eval or Function)");

  // execute(args, context): the second parameter, under the name it has there
  const params =
    /\bexecute\s*(?:=|:)?\s*(?:async\s*)?(?:function\s*\w*\s*)?\(\s*(?:\{[^}]*\}|\w+)?\s*,\s*(\{[^}]*\}|\w+)/.exec(
      text,
    )?.[1];
  const used = new Set<string>();
  let unknown = !params;
  const destructured = (names: string) =>
    names
      .replace(/[{}]/g, "")
      .split(",")
      .map((n) => n.split(":")[0].split("=")[0].trim())
      .filter(Boolean)
      .forEach((n) => used.add(n));
  if (params?.startsWith("{")) destructured(params);
  else if (params) {
    for (const m of text.matchAll(
      new RegExp(`\\b${params}\\s*\\??\\.\\s*(\\w+)`, "g"),
    ))
      used.add(m[1]);
    for (const m of text.matchAll(
      new RegExp(`(\\{[^{}]*\\})\\s*=\\s*${params}\\b`, "g"),
    ))
      destructured(m[1]);
    // handed on as a whole: what is done with it cannot be told
    unknown = new RegExp(
      `[(,=]\\s*${params}\\s*[),;\\n]|\\b${params}\\s*\\[`,
    ).test(text.replace(/\bexecute\b[^{]*\{/, ""));
  }
  for (const name of used)
    if (!Object.hasOwn(API, name))
      wrong.push(
        `context.${name} does not exist; there are ${Object.keys(API).join(", ")}`,
      );
  const kinds = new Set(permissions.map((p) => p.split(":")[0]));
  for (const name of used) {
    const needs = API[name];
    if (needs && !kinds.has(needs))
      wrong.push(
        `it uses context.${name}, but does not ask for the permission "${needs === "tool" ? "tools" : needs}"`,
      );
  }
  if (!unknown) {
    const needed = new Set([...used].map((n) => API[n]).filter(Boolean));
    for (const k of kinds)
      if (!needed.has(k))
        wrong.push(
          `it asks for "${k === "tool" ? "tools" : k}" and never uses it; ask only for what is needed`,
        );
  }
  if (permissions.includes("network:*"))
    worth.push("it may talk to any server; name the ones it needs");
  if (
    permissions.some((p) => /^run:(node|bash|sh|zsh|python3?|npx|env)$/.test(p))
  )
    worth.push("it may run a program that can run anything");
  return { wrong, worth };
}

interface TestCase extends FakeCase {
  name: string;
  args: Record<string, unknown>;
  expect: { result?: unknown; contains?: string[]; error?: string };
  writes?: Record<string, string>;
}

function readTests(text: string | undefined): {
  cases: TestCase[];
  problems: string[];
} {
  if (text === undefined)
    return {
      cases: [],
      problems: [
        `${TESTS_FILE} is missing: a list like [{"name":"counts","args":{},"files":{"a.ts":"x"},"expect":{"contains":"1"}}]`,
      ],
    };
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return {
      cases: [],
      problems: [`${TESTS_FILE} is not valid JSON: ${(e as Error).message}`],
    };
  }
  if (!Array.isArray(raw) || raw.length === 0)
    return { cases: [], problems: [`${TESTS_FILE} must be a list of tests`] };
  const problems: string[] = [];
  if (raw.length > MAX_TESTS)
    problems.push(`more than ${MAX_TESTS} tests; keep the ones that matter`);
  const cases = raw.slice(0, MAX_TESTS).map((c: any, i: number): TestCase => {
    const name = String(c?.name ?? `test ${i + 1}`);
    const e = c?.expect;
    if (
      !e ||
      typeof e !== "object" ||
      (!("result" in e) && e.contains === undefined && e.error === undefined)
    )
      problems.push(
        `"${name}" does not say what to expect: {"result": …}, {"contains": "text"} or {"error": "text"}`,
      );
    return {
      ...c,
      name,
      args: c?.args ?? {},
      expect: {
        ...e,
        ...(e?.contains !== undefined && { contains: [e.contains].flat() }),
      },
    };
  });
  return { cases, problems };
}

const same = (a: unknown, b: unknown): boolean =>
  JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const sorted = (v: any): any =>
  Array.isArray(v)
    ? v.map(sorted)
    : v && typeof v === "object"
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, sorted(v[k])]),
        )
      : v;
const clip = (s: string) => (s.length > 200 ? `${s.slice(0, 200)}…` : s);

/** One test; what is wrong, or nothing. */
async function runCase(
  code: string,
  d: Definition,
  c: TestCase,
): Promise<string | undefined> {
  const { args, problems } = checkArguments(d.parameters, c.args);
  if (problems.length > 0)
    return c.expect.error !== undefined &&
      problems.join("; ").includes(c.expect.error)
      ? undefined
      : `its arguments are wrong: ${problems.join("; ")}`;
  const written: Record<string, string> = {};
  let text: string;
  try {
    const { result } = await runScript({
      source: code,
      file: TOOL_FILE,
      args,
      info: {
        apiVersion: 1,
        workspace: "/workspace",
        ...(d.permissions.includes("read") && { currentFile: c.currentFile }),
        env: Object.fromEntries(
          Object.entries(c.env ?? {}).filter(([k]) =>
            d.permissions.includes(`env:${k}`),
          ),
        ),
      },
      timeoutMs: Math.min(d.timeoutMs, TEST_MS),
      maxResultChars: 100_000,
      host: fakeHost(c, d.permissions, written),
    });
    text = result.text;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return c.expect.error !== undefined && message.includes(c.expect.error)
      ? undefined
      : `it failed: ${clip(message)}`;
  }
  if (c.expect.error !== undefined)
    return `it should have failed with "${c.expect.error}" and returned ${clip(text)}`;
  if ("result" in c.expect) {
    let got: unknown = text;
    if (typeof c.expect.result !== "string")
      try {
        got = JSON.parse(text);
      } catch {
        /* compared as text */
      }
    if (!same(got, c.expect.result))
      return `expected ${clip(JSON.stringify(c.expect.result))}, got ${clip(text)}`;
  }
  for (const part of c.expect.contains ?? [])
    if (!text.includes(String(part)))
      return `"${part}" is not in the result ${clip(text)}`;
  for (const [file, content] of Object.entries(c.writes ?? {}))
    if (written[file] !== content)
      return written[file] === undefined
        ? `it did not write ${file}`
        : `${file} should be ${clip(content)}, but is ${clip(written[file])}`;
  return undefined;
}

export interface CheckedTool {
  checks: Check[];
  definition?: Definition;
}

export async function checkTool(
  files: Files,
  name: string,
): Promise<CheckedTool> {
  const code = files[TOOL_FILE];
  if (code === undefined)
    return {
      checks: [{ name: "Files", ok: false, detail: `${TOOL_FILE} is missing` }],
    };
  const extra = Object.keys(files).filter(
    (f) => /\.m?js$/.test(f) && f !== TOOL_FILE,
  );
  if (extra.length > 0)
    return {
      checks: [
        {
          name: "Files",
          ok: false,
          detail: `a tool is one script; ${extra.join(", ")} would be loaded as other tools`,
        },
      ],
    };
  const { definition: d, problem } = await understandScript(code, TOOL_FILE);
  if (!d) return { checks: [{ name: "Script", ok: false, detail: problem }] };
  const checks: Check[] = [];
  checks.push({
    name: "Script and schema",
    ok: d.name === name,
    detail:
      d.name === name
        ? undefined
        : `it defines "${d.name}", but the tool is called "${name}"`,
  });
  const { wrong, worth } = inspectCode(code, d.permissions);
  checks.push({
    name: "Permissions",
    ok: wrong.length === 0,
    detail:
      [...wrong, ...worth].join("; ") ||
      d.permissions.map(describePermission).join("; ") ||
      "none needed",
  });
  const { cases, problems } = readTests(files[TESTS_FILE]);
  if (problems.length === 0)
    for (const c of cases) {
      const fault = await runCase(code, d, c);
      if (fault) problems.push(`"${c.name}": ${fault}`);
    }
  checks.push({
    name: "Tests",
    ok: problems.length === 0,
    detail:
      problems.join("; ") ||
      `${cases.length} passed, with made-up files and answers`,
  });
  return { checks, definition: d };
}
