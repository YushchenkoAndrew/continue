import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { OutputBuffer } from "./outputBuffer";
import {
  countsLine,
  forModel,
  runningTests,
  summaryOf,
  TestRun,
  testResultOf,
} from "./testResult";

/** The files in `fixtures` are what Jest and Vitest 3.2.6 really printed for the same small tests. */
const read = (name: string) =>
  fs.readFileSync(path.join(__dirname, "fixtures", name), "utf8");
const FX = "/tmp/work73/fx";
const result = (run: Partial<TestRun> = {}) =>
  testResultOf({
    command: "npx jest",
    cwd: FX,
    stdout: "",
    stderr: "",
    exitCode: 0,
    startedAt: 1000,
    finishedAt: 3500,
    ...run,
  });

describe("Jest", () => {
  it("passed, with the tests of the file by their full names", () => {
    const r = result({ stderr: read("jest-passed.txt") });
    expect(r).toMatchObject({
      status: "passed",
      runner: "jest",
      durationMs: 2500,
      counts: { total: 3, passed: 1, failed: 0, skipped: 2 },
      failures: [],
      notes: [],
      parser: { id: "jest-text", completeness: "complete" },
    });
    expect(r.files).toEqual([
      {
        file: "src/pass.test.js",
        status: "passed",
        tests: [
          { name: "orders › adds", status: "passed" },
          { name: "orders › later", status: "skipped" },
          { name: "orders › some day", status: "skipped" },
        ],
      },
    ]);
  });

  it("failed: every test with its message and place, and the file that could not be run", () => {
    const r = result({ stderr: read("jest-failed.txt"), exitCode: 1 });
    expect(r.status).toBe("failed");
    expect(r.counts).toEqual({ total: 6, passed: 2, failed: 2, skipped: 2 });
    expect(r.files.map((f) => [f.file, f.status])).toEqual([
      ["src/fail.test.js", "failed"],
      ["src/broken.test.js", "failed"],
      ["src/pass.test.js", "passed"],
    ]);
    const [diff, throws, broken] = r.failures;
    expect(r.failures).toHaveLength(3); // what a test logged is none
    expect(diff).toMatchObject({
      file: "src/fail.test.js",
      suites: ["GET /v1/requests/:id", "output"],
      name: "returns the answer in the output field",
      location: { file: "src/fail.test.js", line: 4, column: 44 },
    });
    expect(diff.message).toContain('-   "value": Object {');
    expect(diff.message).not.toContain("> 4 |");
    expect(diff.stack).toContain("> 4 |");
    expect(throws.message).toBe(
      "TypeError: Cannot read properties of undefined (reading 'id')",
    );
    expect(broken).toMatchObject({
      name: null,
      suites: [],
      message: "Cannot find module './nope' from 'src/broken.test.js'",
      location: { file: "src/broken.test.js", line: 1 },
    });
    expect(r.parser.completeness).toBe("complete");
  });

  it("failures that are printed again at the end count once", () => {
    const out = read("jest-failed.txt");
    const failures = out.slice(0, out.indexOf("PASS src/pass"));
    const r = result({
      exitCode: 1,
      stderr: out.replace(
        "Test Suites:",
        `Summary of all failing tests\n${failures}\nTest Suites:`,
      ),
    });
    expect(r.failures).toHaveLength(3);
    expect(r.files).toHaveLength(3);
  });

  it("a coverage threshold: the tests passed, the process did not", () => {
    const r = result({
      stderr: `${read("jest-passed.txt")}\nJest: "global" coverage threshold for lines (80%) not met: 40%\n`,
      exitCode: 1,
    });
    expect(r.status).toBe("failed");
    expect(r.notes).toEqual([
      'Jest: "global" coverage threshold for lines (80%) not met: 40%',
      "All tests that ran are reported as passed, but the process ended with exit code 1.",
    ]);
  });
});

describe("Vitest", () => {
  it("passed", () => {
    expect(result({ stdout: read("vitest-passed.txt") })).toMatchObject({
      status: "passed",
      runner: "vitest",
      counts: { total: 3, passed: 1, failed: 0, skipped: 2 },
      files: [{ file: "pass.test.js", status: "passed" }],
      parser: { id: "vitest-text", completeness: "complete" },
    });
  });
  it("failed, with the results on one stream and the reasons on the other", () => {
    const r = result({
      cwd: `${FX}/v`,
      stdout: read("vitest-failed.stdout.txt"),
      stderr: read("vitest-failed.stderr.txt"),
      exitCode: 1,
    });
    expect(r).toMatchObject({
      status: "failed",
      counts: { total: 6, passed: 2, failed: 2, skipped: 2 },
      parser: { completeness: "complete" },
    });
    expect(r.failures.map((f) => [f.file, f.name, f.location?.line])).toEqual([
      ["broken.test.js", null, 2],
      ["fail.test.js", "returns the answer in the output field", 5],
      ["fail.test.js", "throws", 9],
    ]);
    expect(r.failures[1].suites).toEqual(["GET /v1/requests/:id", "output"]);
    expect(r.files[0].tests.map((t) => t.status)).toEqual([
      "failed",
      "passed",
      "failed",
    ]);
  });
});

describe("the JSON report", () => {
  it("is taken when the project's own script asks for it", () => {
    const r = result({ stdout: `> jest --json\n\n${read("jest.json")}` });
    expect(r.parser).toMatchObject({ id: "json", completeness: "complete" });
    expect(r.counts).toEqual({ total: 6, passed: 2, failed: 2, skipped: 2 });
    expect(r.failures[0]).toMatchObject({
      file: "src/fail.test.js",
      suites: ["GET /v1/requests/:id", "output"],
      location: { file: "src/fail.test.js", line: 4 },
    });
    expect(r.files.find((f) => f.file === "src/pass.test.js")?.status).toBe(
      "passed",
    );
  });
  it("cut off: said, and nothing is made up", () => {
    const r = result({
      stdout: read("jest.json").slice(0, 900),
      exitCode: 1,
      runner: "jest",
    });
    expect(r.status).toBe("failed");
    expect(r.counts.total).toBeNull();
    expect(r.parser.completeness).toBe("none");
    expect(r.notes).toContain("The JSON report could not be read.");
  });
});

describe("the exit code decides", () => {
  it("nonzero with nothing but passed tests is a failure, and the contradiction is said", () => {
    const r = result({ stderr: read("jest-passed.txt"), exitCode: 1 });
    expect(r.status).toBe("failed");
    expect(r.notes[0]).toMatch(/reported as passed, but .* exit code 1/);
  });
  it("zero with failed tests is not a pass", () => {
    const r = result({ stderr: read("jest-failed.txt"), exitCode: 0 });
    expect(r.status).toBe("unknown");
    expect(r.notes[0]).toMatch(/reports failed tests, but .* exit code 0/);
  });
  it("without details of a known runner there are no counts, not zero", () => {
    const r = result({ stdout: "ok\tshop/orders\t0.01s", runner: "go" });
    expect(r).toMatchObject({
      status: "passed",
      counts: { total: null, passed: null, failed: null, skipped: null },
      parser: { completeness: "none" },
    });
    expect(result({ stdout: "done", runner: undefined }).status).toBe(
      "unknown",
    );
  });
  it.each([
    [{ timedOut: true, exitCode: null, signal: "SIGKILL" }, "timed_out"],
    [{ cancelled: true, exitCode: null, signal: "SIGKILL" }, "cancelled"],
    [{ startError: "ENOENT", exitCode: null }, "unknown"],
    [{ exitCode: null, signal: "SIGSEGV" }, "failed"],
    [
      { exitCode: 1, stdout: "No tests found, exiting with code 1" },
      "no_tests",
    ],
    [
      { exitCode: 1, stderr: "No test files found, exiting with code 1" },
      "no_tests",
    ],
  ] as [Partial<TestRun>, string][])("%j is %s", (run, status) => {
    expect(result(run).status).toBe(status);
  });
});

describe("output as it comes", () => {
  it("colours do not matter", () => {
    const E = "\u001b[";
    const colored = read("jest-failed.txt")
      .replace(/^(PASS|FAIL)/gm, `${E}7m${E}1m$1${E}0m`)
      .replace(/●/g, `${E}31m●${E}39m`)
      .replace(/(\d+ failed)/g, `${E}1m${E}31m$1${E}39m${E}22m`);
    expect(result({ stderr: colored, exitCode: 1 })).toEqual(
      result({ stderr: read("jest-failed.txt"), exitCode: 1 }),
    );
  });
  it("in pieces of any size it is the same", () => {
    const out = new OutputBuffer();
    for (const piece of read("jest-failed.txt").match(/[\s\S]{1,7}/g)!)
      out.add(piece);
    expect(out.text()).toBe(read("jest-failed.txt"));
    expect(out.end(20)).toBe(read("jest-failed.txt").slice(-20));
  });
  it("a very long one keeps its beginning and its end, where the result is", () => {
    const out = new OutputBuffer(5000);
    out.add("FIRST LINE\n");
    for (let i = 0; i < 5000; i++) out.add(`line ${i} of a noisy test\n`);
    out.add(read("jest-failed.txt"));
    expect(out.truncated).toBe(true);
    const text = out.text();
    expect(text.length).toBeLessThan(11_000);
    expect(text).toMatch(/^FIRST LINE/);
    const r = result({ stderr: text, truncated: true, exitCode: 1 });
    expect(r.counts.failed).toBe(2);
    expect(r.parser.completeness).toBe("partial");
    expect(r.notes[0]).toContain("too long to keep");
  });
  it("cut before the counts: what is there is shown as a part", () => {
    const r = result({
      stderr: read("jest-failed.txt").split("Test Suites:")[0],
      exitCode: 1,
    });
    expect(r.counts.total).toBeNull();
    expect(r.failures).toHaveLength(3);
    expect(r.parser.completeness).toBe("partial");
  });
  it("a test that prints something like a result does not change it", () => {
    const r = result({
      stdout: "Tests: 9 failed, 9 total\nPASS the salt\n",
      stderr: read("jest-passed.txt"),
    });
    expect(r.counts).toMatchObject({ total: 3, failed: 0 });
    expect(r.files).toHaveLength(1);
  });
  it("stays small, whatever the runner printed", () => {
    const one = (n: number) =>
      `FAIL src/f${n}.test.js\n  ● case ${n}\n\n    ${"long ".repeat(3000)}\n\n      at x (src/f${n}.test.js:1:1)\n`;
    const r = result({
      stderr: Array.from({ length: 200 }, (_, n) => one(n)).join("\n"),
      exitCode: 1,
    });
    expect(r.failures).toHaveLength(20);
    expect(r.moreFailures).toBe(180);
    expect(JSON.stringify(r).length).toBeLessThan(60_000);
  });
});

describe("in words", () => {
  it("the model gets the outcome, the counts of the tests and the failures, not the log", () => {
    const text = forModel(
      result({ stderr: read("jest-failed.txt"), exitCode: 1 }),
    );
    expect(text.split("\n").slice(0, 2)).toEqual([
      "npx jest → FAILED (exit 1) in 2.5s",
      "Tests: 2 failed, 2 skipped, 2 passed, 6 total",
    ]);
    expect(text).toContain(
      "1. src/fail.test.js › GET /v1/requests/:id › output › returns the answer in the output field (src/fail.test.js:4)",
    );
    expect(text).not.toContain("hello from a test");
    expect(text).not.toContain("jest-resolve");
    expect(
      forModel(result({ stderr: read("jest-passed.txt") })).split("\n"),
    ).toHaveLength(2);
  });
  it("the record of the task has the tests, not the files", () => {
    expect(summaryOf(result({ stderr: read("jest-passed.txt") }))).toBe(
      "Tests: 2 skipped, 1 passed, 3 total",
    );
    expect(
      countsLine({ total: null, passed: null, failed: null, skipped: null }),
    ).toBeUndefined();
  });
  it("while it runs there is only the end of the output", () => {
    const r = runningTests({
      command: "c",
      cwd: "/",
      startedAt: 5,
      stdout: "x".repeat(5000),
      stderr: "",
    });
    expect(r).toMatchObject({ status: "running", durationMs: null });
    expect(r.stdout.length).toBeLessThan(900);
  });
});

describe("what failed is what the tests need", () => {
  const all = result({ exitCode: 1, stderr: read("jest-setup.txt") });
  /** The part of the output that is about one file, as a run of only that file prints it. */
  const only = (file: string) =>
    result({
      exitCode: 1,
      stderr: `FAIL ${
        read("jest-setup.txt")
          .split(/^FAIL /m)
          .find((p) => p.startsWith(file))!
          .split("Test Suites:")[0]
      }`,
    });

  it("a service that does not run: said with its error, and the counts stay those of the runner", () => {
    const r = only("test/requests.e2e.spec.js");
    expect(r.status).toBe("failed");
    expect(r.notes.join()).toMatch(
      /The set-up failed, not a check .*: connect ECONNREFUSED 127\.0\.0\.1:5439/,
    );
    const text = forModel(r);
    expect(text).toContain("should build requests test application");
    expect(text.match(/ECONNREFUSED/g)).toHaveLength(2); // the note and the first of the two
    expect(text).toContain("the same as 1.");
  });

  it("an application that did not start, with the error only printed", () => {
    const r = only("test/swallowed.spec.js");
    expect(r.failures[0].message).toContain("toBeDefined");
    expect(r.notes.join()).toMatch(
      /can be the reason: .*Nest can't resolve dependencies of the RequestsService/,
    );
  });

  it("a hook that took too long, and a file that could not be loaded", () => {
    expect(only("test/hook.spec.js").notes.join()).toContain(
      "The set-up failed",
    );
    expect(only("test/bad.spec.js").notes.join()).toMatch(
      /The set-up failed.*Cannot find module/,
    );
  });

  it("a check that failed is only that", () => {
    expect(only("test/plain.spec.js").notes).toEqual([]);
    // two checks, and one file of which nothing could be loaded
    expect(
      result({ exitCode: 1, stderr: read("jest-failed.txt") }).notes.join(),
    ).toMatch(/^1 of 3 failures are of the set-up/);
  });

  it("some of each: how many", () => {
    expect(all.counts).toMatchObject({ failed: 6, total: 7 });
    expect(all.notes.join()).toMatch(/5 of 7 failures are of the set-up/);
  });
});
