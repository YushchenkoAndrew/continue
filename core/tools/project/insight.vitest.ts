import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { projectIde } from "../../database/testIde";
import { writeFiles } from "../../database/project/testProjects";
import { parsePatch } from "../../git/gitInsight";
import { walkDirCache } from "../../indexing/walkDir";
import {
  fileInspectImpl,
  sections,
  tables,
} from "../implementations/fileInspect";
import { gitInspectImpl } from "../implementations/gitInspect";
import { testInspectImpl } from "../implementations/testInspect";
import { forgetIndexes } from "../projectIndex/projectIndex";
import { forgetRuns, frames, keepRun } from "../verification/runs";
import { testResultOf } from "../verification/testResult";

let dir: string;
let ide: any;
const git = (...a: string[]) =>
  execFileSync("git", ["-c", "user.name=Ann", "-c", "user.email=a@x", ...a], {
    cwd: dir,
    env: {
      ...process.env,
      GIT_COMMITTER_DATE: "2026-01-02T00:00:00Z",
      GIT_AUTHOR_DATE: "2026-01-02T00:00:00Z",
    },
  }).toString();
const put = (files: Record<string, string>) => writeFiles(dir, files);
const commit = (m: string) => {
  git("add", "-A");
  git("commit", "-qm", m);
};
const refresh = () => {
  forgetIndexes();
  walkDirCache.invalidate();
};
const extras = () =>
  ({
    ide,
    toolCallId: "t",
    config: { selectedModelByRole: { chat: { contextLength: 65536 } } },
  }) as any;
const run = (tool: any) => async (args: any) =>
  (await tool(args, extras()))[0].content as string;
const inspect = run(gitInspectImpl);
const tests = run(testInspectImpl);
const files = run(fileInspectImpl);

const PRICE = `import { rate } from "./rate";

export function total(items: number[], country: string) {
  const sum = items.reduce((a, b) => a + b, 0);
  if (sum < 0) throw new Error(\`The total of an order cannot be negative: \${sum}\`);
  return sum * rate(country);
}

export class Cart {
  items: number[] = [];
  add(price: number) {
    this.items.push(price);
  }
}
`;
beforeAll(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "insight-")));
  git("init", "-q", "-b", "main");
  put({
    "src/price.ts": PRICE.replace("if (sum < 0)", "if (sum < -1)"),
    "src/rate.ts":
      'export const rate = (c: string) => (c === "UA" ? 1.2 : 1);\nexport function oldRate() { return 1; }\n',
    "src/shop.ts":
      'import { total } from "./price";\nimport { oldRate } from "./rate";\nexport const pay = () => total([1], "UA") * oldRate();\n',
    "test/price.test.ts":
      'import { total } from "../src/price";\ntest("adds", () => { expect(total([1, 2], "DE")).toBe(3); });\n',
    "package.json": '{\n  "dependencies": {\n    "a": "^1.0.0"\n  }\n}\n',
    "docs/guide.md":
      "# Guide\n\nSee [setup](setup.md), [gone](missing.md), [web](https://x.example), [below](#prices) and [nowhere](#nope).\n\n```sh\n# not a heading\n```\n\n## Prices\n\n| Country | Rate |\n|---|---:|\n| UA | 1.2 |\n| DE | 1 |\n\n### Details\ntext\n\n## End\n",
    "docs/setup.md":
      "Setup\n=====\n\nPart\n----\nIt is described in guide.md.\n",
    "docs/copy.md":
      "Setup\n=====\n\nPart\n----\nIt is described in guide.md.\n",
    ".env": "TOKEN=abc-Secret\n",
  });
  commit("first version");
  put({ "src/price.ts": PRICE });
  commit("refuse negative totals");
  put({
    "src/shop.ts":
      'import { total } from "./price";\nimport { oldRate } from "./rate";\nexport const pay = () => total([1, 2], "UA") * oldRate();\n',
    "src/rate.ts":
      'export const rate = (c: string) => (c === "UA" ? 1.21 : 1);\nexport function oldRate() { return 1; }\n',
  });
  commit("rate and shop");
  put({
    "src/shop.ts":
      'import { total } from "./price";\nimport { oldRate } from "./rate";\nexport const pay = () => total([1, 2, 3], "UA") * oldRate();\n',
    "src/rate.ts":
      'export const rate = (c: string) => (c === "UA" ? 1.22 : 1);\nexport function oldRate() { return 1; }\n',
  });
  commit("rate and shop again");
  ide = projectIde(dir).ide;
  refresh();
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("Git", () => {
  it("who changed a function, and what brought a text", async () => {
    const t = await inspect({
      what: "trace",
      path: "src/price.ts",
      symbol: "total",
    });
    expect(t).toMatch(
      /total \(lines 3-7\), as in the last commit: 2 commits changed it/,
    );
    expect(t).toMatch(/refuse negative totals\n.*first version {2}← made it/);
    expect(
      await inspect({ what: "trace", path: "src/price.ts", line: 9, end: 14 }),
    ).toMatch(/1 commits changed it/);
    const i = await inspect({ what: "introduced", text: "sum < 0" });
    expect(i).toMatch(
      /Introduced by .*refuse negative totals \(src\/price\.ts\)/,
    );
    expect(
      await inspect({ what: "introduced", text: "never written" }),
    ).toContain("No commit of this branch");
    await expect(
      inspect({ what: "trace", path: "src/price.ts", symbol: "nope" }),
    ).rejects.toThrow(/nope was not found/);
    await expect(
      inspect({ what: "trace", path: ".env", line: 1 }),
    ).rejects.toThrow(/secret-like/);
    await expect(
      inspect({ what: "trace", path: "../x", line: 1 }),
    ).rejects.toThrow();
    await expect(
      inspect({ what: "changes", from: "--output=x" }),
    ).rejects.toThrow();
  });
  it("what the changes do, and what usually goes wrong", async () => {
    expect(await inspect({ what: "changes" })).toContain("no changes");
    put({
      "src/price.ts": PRICE.replace(
        "country: string)",
        "country: string, date: Date)",
      ).replace("return sum", "console.log(sum);\n  return sum"),
      "src/rate.ts":
        'export const rate = (c: string) => (c === "UA" ? 1.2 : 1);\n',
      "src/fresh.ts": "export const fresh = 1;\n",
      "package.json":
        '{\n  "dependencies": {\n    "a": "^1.0.0",\n    "b": "^2.0.0"\n  }\n}\n',
      ".env": "TOKEN=other-Secret\n",
    });
    refresh();
    const t = await inspect({ what: "changes" });
    expect(t).toMatch(/the working tree against HEAD: 5 files/);
    expect(t).toMatch(/M src\/price\.ts \+\d+ -\d+; changed in: total/);
    expect(t).toMatch(/M src\/rate\.ts .*gone: oldRate/);
    expect(t).toContain("new, not added to Git yet: src/fresh.ts");
    expect(t).toMatch(
      /total has other parameters: \(items: number\[\], country: string\) → \(items: number\[\], country: string, date: Date\)/,
    );
    expect(t).toContain(
      "oldRate is gone from src/rate.ts, and src/shop.ts names it",
    );
    expect(t).toMatch(/src\/price\.ts:\d+ adds output for debugging/);
    expect(t).toContain("source files are changed, and no test is");
    expect(t).toContain(
      "package.json has other dependencies, and no lock file is changed",
    );
    expect(t).not.toContain("Secret");
    git("checkout", "-q", "--", ".");
    fs.rmSync(path.join(dir, "src/fresh.ts"));
    refresh();
    // two commits
    expect(
      await inspect({ what: "changes", from: "HEAD~3", to: "HEAD~2" }),
    ).toMatch(/HEAD~3 → HEAD~2: 1 files/);
  });
  it("a patch with odd lines in it", () => {
    const p = parsePatch(
      "diff --git a/x.sql b/x.sql\n--- a/x.sql\n+++ b/x.sql\n@@ -1,2 +1 @@ function f() {\n--- a comment\n-+++ b\n+new\ndiff --git a/gone.ts b/gone.ts\n--- a/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n",
    );
    expect(p.get("x.sql")).toEqual({
      places: ["f"],
      minus: [
        { line: 1, text: "-- a comment" },
        { line: 2, text: "+++ b" },
      ],
      plus: [{ line: 1, text: "new" }],
    });
    expect(p.get("gone.ts")!.minus).toHaveLength(1);
  });
});

describe("tests and errors", () => {
  beforeEach(() => forgetRuns());
  const result = (
    tests: Record<string, "passed" | "failed">,
    o: { stack?: string; message?: string } = {},
  ) => {
    const failed = Object.values(tests).filter((s) => s === "failed").length;
    const json = {
      numTotalTests: Object.keys(tests).length,
      success: failed === 0,
      numPassedTests: Object.keys(tests).length - failed,
      numFailedTests: failed,
      numPendingTests: 0,
      testResults: [
        {
          name: path.join(dir, "test/price.test.ts"),
          status: failed ? "failed" : "passed",
          assertionResults: Object.entries(tests).map(([title, status]) => ({
            title,
            fullName: title,
            ancestorTitles: [],
            status,
            failureMessages:
              status === "failed"
                ? [
                    `${o.message ?? "Error: expected 3 to be 4"}\n${o.stack ?? `    at Object.<anonymous> (${dir}/test/price.test.ts:2:30)`}`,
                  ]
                : [],
          })),
        },
      ],
    };
    return testResultOf({
      command: "npx jest",
      cwd: dir,
      runner: "jest",
      stdout: JSON.stringify(json),
      stderr: "",
      exitCode: failed ? 1 : 0,
      startedAt: Date.now(),
      finishedAt: Date.now() + 5,
    });
  };
  it("a failure is followed to the source, and what is seen is kept apart from what is likely", async () => {
    expect(await tests({ what: "failure" })).toContain("No test run is known");
    put({ "src/price.ts": PRICE.replace("return sum", "\n  return sum") });
    refresh();
    keepRun(
      result(
        { adds: "failed", other: "passed" },
        {
          message: "Error: The total of an order cannot be negative: -5",
          stack: `    at total (${dir}/src/price.ts:5:22)\n    at Object.<anonymous> (${dir}/test/price.test.ts:2:30)\n    at run (${dir}/node_modules/jest/x.js:1:1)`,
        },
      ),
    );
    const t = await tests({ what: "failure" });
    expect(t).toMatch(/Observed: it comes out at src\/price\.ts:5 in total/);
    expect(t).toMatch(/> 5: {3}if \(sum < 0\) throw/);
    expect(t).toMatch(
      /The way there: src\/price\.ts:5 in total ← test\/price\.test\.ts:2/,
    );
    expect(t).toMatch(
      /The message is written in one place of the source:\n {2}src\/price\.ts:5/,
    );
    expect(t).toMatch(
      /Likely: src\/price\.ts is on the way and changed since the last commit.*not the proven cause/,
    );
    git("checkout", "-q", "--", ".");
  });
  it("two runs next to each other, and tests that cannot be relied on", async () => {
    keepRun(result({ a: "passed", b: "failed", c: "passed" }), "s1");
    keepRun(result({ a: "failed", b: "passed", c: "passed" }), "s1");
    const t = await tests({ what: "compare" });
    expect(t).toMatch(/Fail now and did not before \(1\):\n {2}- .*› a: /);
    expect(t).toMatch(/Pass now and failed before \(1\):\n {2}- .*› b/);
    expect(t).toContain(
      "were not changed in between: a different outcome comes from something else",
    );
    const f = await tests({ what: "flaky" });
    expect(f).toMatch(
      /not reliable\n {2}- .*› a: failed in 1 of 2 runs \(R1 passed, R2 failed\)/,
    );
    forgetRuns();
    keepRun(result({ a: "passed" }), "s1");
    keepRun(result({ a: "failed" }), "s2");
    expect(await tests({ what: "flaky" })).toMatch(
      /files were changed in between, which can be the reason/,
    );
    expect(await tests({ what: "compare", a: "R9" })).toContain(
      "There are not two runs to compare",
    );
  });
  it("stacks of other languages", () => {
    expect(
      frames(
        'Traceback (most recent call last):\n  File "/app/shop/price.py", line 12, in total\n    raise ValueError()',
      ),
    ).toEqual([{ file: "/app/shop/price.py", line: 12, name: "total" }]);
    expect(
      frames("java.lang.X: y\n\tat com.shop.Price.total(Price.java:12)"),
    ).toEqual([{ file: "Price.java", line: 12, name: "Price.total" }]);
    expect(
      frames(
        "goroutine 1 [running]:\nmain.total(0x1)\n\t/app/price.go:12 +0x1d",
      ),
    ).toEqual([{ file: "/app/price.go", line: 12 }]);
    expect(
      frames("   at Shop.Price.Total() in C:\\app\\Price.cs:line 12"),
    ).toEqual([
      { file: "C:\\app\\Price.cs", line: 12, name: "Shop.Price.Total()" },
    ]);
    expect(frames(" ❯ total src/price.ts:5:22")).toEqual([
      { file: "src/price.ts", line: 5, name: "total" },
    ]);
    expect(
      frames("    at async Promise.all (index 0)\n    at file:///app/a.js:3:4"),
    ).toEqual([{ file: "/app/a.js", line: 3 }]);
  });
  it("an error that was pasted", async () => {
    const t = await tests({
      what: "error",
      text: `Unhandled:\nError: The total of an order cannot be negative: -7\n    at total (/somewhere/else/src/price.ts:5:3)\n    at node:internal/x:1:1`,
    });
    expect(t).toMatch(/Observed: it comes out at src\/price\.ts:5 in total/);
    expect(
      await tests({ what: "error", text: "TypeError: x is not a function" }),
    ).toMatch(/There is no stack in it[^]*not in the source/);
    await expect(tests({ what: "error" })).rejects.toThrow(/`text` is missing/);
  });
});

describe("files", () => {
  it("the structure of documents and data", async () => {
    const t = await files({ what: "structure", path: "docs/guide.md" });
    expect(t).toMatch(
      /4 headings, 1 tables\n {2}Guide \(1-\d+\)\n {4}Prices \(9-18\)\n {6}Details \(16-18\)\n {4}End/,
    );
    expect(await files({ what: "structure", path: "docs/setup.md" })).toMatch(
      /Setup \(1-\d+\)\n {4}Part/,
    );
    expect(await files({ what: "structure", path: "package.json" })).toMatch(
      /dependencies: 1 keys\n {4}a: string/,
    );
    expect(
      await files({ what: "section", path: "docs/guide.md", name: "details" }),
    ).toMatch(/lines 16-18\n### Details\ntext/);
    await expect(
      files({ what: "section", path: "docs/guide.md", name: "x" }),
    ).rejects.toThrow(/It has: Guide; Prices/);
    expect(await files({ what: "tables", path: "docs/guide.md" })).toMatch(
      /Table 1 in line 11, 2 rows: Country \| Rate\n {2}UA \| 1\.2/,
    );
    await expect(files({ what: "structure", path: ".env" })).rejects.toThrow(
      /may hold credentials/,
    );
    await expect(
      files({ what: "structure", path: "../../etc/passwd" }),
    ).rejects.toThrow();
  });
  it("headings that are none, and those of other formats", () => {
    expect(
      sections(
        "---\ntitle: x\n---\n# A\n~~~\n# no\n~~~\nText\n---\n",
        "a.md",
      ).map((s) => s.title),
    ).toEqual(["A", "Text"]);
    expect(
      sections("Title\n=====\n\nA\n-\nB one\n-----\n", "a.rst").map((s) => [
        s.level,
        s.title,
      ]),
    ).toEqual([
      [1, "Title"],
      [2, "B one"],
    ]);
    expect(sections("= Doc\n== Part\n", "a.adoc").map((s) => s.level)).toEqual([
      1, 2,
    ]);
    expect(
      sections("1. Scope\n\ntext\n\n1.1 Terms of it\n", "a.txt").map((s) => [
        s.level,
        s.title,
      ]),
    ).toEqual([
      [1, "1. Scope"],
      [2, "1.1 Terms of it"],
    ]);
    expect(tables("a \\| b | c\n--|--\n1 | 2")[0]).toMatchObject({
      header: ["a \\| b", "c"],
      rows: [["1", "2"]],
    });
  });
  it("links, copies, sizes, and what belongs together", async () => {
    const r = await files({ what: "references", path: "docs/guide.md" });
    expect(r).toMatch(
      /Broken \(2\):\n {2}line 3: missing\.md .*\n {2}line 3: #nope/,
    );
    expect(r).toMatch(
      /Named in 2 files:\n {2}docs\/copy\.md:6\n {2}docs\/setup\.md:6/,
    );
    expect(await files({ what: "duplicates" })).toMatch(
      /docs\/copy\.md, docs\/setup\.md/,
    );
    expect(await files({ what: "large", path: "docs" })).toMatch(/^3 files/);
    expect(
      await files({
        what: "compare",
        path: "docs/guide.md",
        with: "docs/setup.md",
      }),
    ).toMatch(/Only in docs\/guide\.md \(4\): Guide; Prices/);
    const b = await files({ what: "related", path: "src/rate.ts" });
    expect(b).toMatch(/Imported by: src\/price\.ts, src\/shop\.ts/);
    expect(b).toMatch(
      /Often changed in the same commit: src\/shop\.ts \(3 times\)/,
    );
  });
});
