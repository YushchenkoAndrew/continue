/** How each kind is written, for the model, when it asks for it. The examples are tested. */
import type { Kind } from "./types";

const TOOL_EXAMPLE = `export default {
  name: "count_matching_files",
  version: "1.0.0",
  description: "Counts the files of a folder whose path matches a pattern",
  parameters: {
    type: "object",
    properties: {
      directory: { type: "string", description: "Folder in the workspace", default: "." },
      pattern: { type: "string", description: "Regular expression for the path" },
    },
    required: ["pattern"],
  },
  permissions: { read: true },
  async execute(args, context) {
    const files = await context.listFiles({ directory: args.directory });
    const wanted = new RegExp(args.pattern);
    const found = files.filter((f) => wanted.test(f));
    return { count: found.length, first: found.slice(0, 10) };
  },
};`;
const TOOL_TESTS = `[
  { "name": "counts", "args": { "pattern": "\\\\.spec\\\\.ts$" },
    "files": { "src/a.ts": "", "test/a.spec.ts": "", "test/b.spec.ts": "" },
    "expect": { "result": { "count": 2, "first": ["test/a.spec.ts", "test/b.spec.ts"] } } }
]`;

const SKILL_EXAMPLE = `---
name: regression-test
description: How to write a regression test for a fixed bug in this project
version: 1.0.0
when_to_use: a bug was fixed, or is to be fixed, and needs a test
when_not_to_use: new features without a bug
keywords: [test, regression, bug]
tools: [run_tests, find_tests]
---
# Purpose
A test that fails without the fix and passes with it.

# Steps
1. Find the test file of the code that was changed (find_tests).
2. Read how it sets things up; use the same factories. Patterns: references/patterns.md
3. Add one test for the case of the bug.

# Verification
Run only that test. It passes, and its name says what was wrong.

# Pitfalls
A failure in beforeAll is the set-up, not the test.`;

const WORKFLOW_EXAMPLE = `name: check-change
description: Shows what was changed, lets the agent review it and runs the tests of a file
version: 1.0.0
inputs:
  test: { description: Test file to run }
steps:
  - id: status
    tool: git_status
  - id: diff
    tool: git_diff
    needs: []            # without needs a step waits for the one before it
  - id: review
    needs: [status, diff]
    do: Review the diff for mistakes. Say what you found.
  - id: go-on
    ask: Run {{inputs.test}} now?
  - id: test
    tool: run_tests
    args: { files: ["{{inputs.test}}"] }
    expect: { tests: passed }
  - id: explain
    when: { step: test, is: failed }
    do: "Explain why the test failed: {{steps.test}}"`;

export const EXAMPLE: Record<Kind, Record<string, string>> = {
  tool: { "index.js": TOOL_EXAMPLE, "tests.json": TOOL_TESTS },
  skill: {
    "SKILL.md": SKILL_EXAMPLE,
    "references/patterns.md":
      "# Patterns\n\nThe test files next to the code show how entities are made.\n",
  },
  workflow: { "workflow.yaml": WORKFLOW_EXAMPLE },
};

const TEXT: Record<Kind, string> = {
  tool: `A custom tool is one JavaScript file, index.js, and tests.json. No imports, no Node: everything comes from context.

context, each with the permission it needs:
- read: readFile(path, {startLine, endLine}) text · listFiles({directory, extensions, limit}) paths · fileExists(path) · currentFile
- write: writeFile(path, text)
- network: ["host"]: fetch(url, {method, headers, body}) {status, ok, headers, body}
- run: ["program"]: run(program, [args]) {exitCode, stdout, stderr}, no shell
- env: ["NAME"]: env.NAME
- tools: ["grep_search"]: callTool(name, args) text of a built-in tool that only reads
- always: log(...), sleep(ms), workspace

Ask for nothing it does not use. Prefer callTool (grep_search, read_symbol, file_outline, git_log …) to reading many files. All functions return promises. Return an object or text; throw an Error to fail. timeoutMs: 10000 unless set.

tests.json is a list of { name, args, expect } with made-up surroundings: files, env, fetch { url: text or {status, body} }, run { "program args": text }, tools { name: text }. expect is { result } (equal), { contains: "text" or a list } or { error: "text" }; writes { path: text } checks what was written.`,
  skill: `A skill is text: SKILL.md with a header, and files under references/ or examples/ for what is long. It runs nothing.

Write what someone needs who does this kind of task here for the first time: the general procedure, not a report of one task. No source code of the project beyond a few lines, no names of single tickets, no passwords, no paths of this machine. Keep SKILL.md below 12,000 characters. Sections: Purpose, Steps, Verification, Pitfalls. Name optional steps as such, and say what is not known.`,
  workflow: `A workflow is one file, workflow.yaml: a list of steps. A step is one of
- tool + args: an ordinary tool call; it asks for approval where that tool does
- do: work for you, in words
- ask: a question to the user; the workflow stops if the answer is no

needs: [ids] (default: the step before) · when: { step, is: ok|failed } or { step, contains } · expect: { contains }; run_tests fails unless the tests passed · optional: true lets the others go on if it fails. {{inputs.name}} and {{steps.id}} put in values; {{steps.id.field}} takes a field of a JSON result. A step that failed stops what needs it. There are no loops, and a workflow cannot start another.`,
};

export const guideFor = (kind: Kind): string =>
  [
    TEXT[kind],
    ...Object.entries(EXAMPLE[kind]).map(([f, c]) => `Example, ${f}:\n${c}`),
    `Then: draft_capability, correct what it finds, change_capability action=install.`,
  ].join("\n\n");
