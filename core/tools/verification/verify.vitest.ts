import { describe, expect, it } from "vitest";
import {
  ProjectFacts,
  sanitizeRelativePaths as paths,
  testCommand,
  userRequestedVerification as asked,
} from "./verify";

const facts = (scripts: Record<string, string>): ProjectFacts => ({
  pkg: { scripts, deps: ["jest"] },
  lockfile: "package-lock.json",
  has: new Set(["package.json"]),
  pythonDeps: [],
});
const E2E = "src/a/__tests__/a.e2e-spec.ts";

describe("the command for a test file", () => {
  const scripts = {
    test: "jest",
    "test:e2e": "JEST_TEST_TYPE=e2e node node_modules/jest/bin/jest.js",
    "test:integration": "start-db && jest && stop-db",
  };
  it("a file of a kind that has its own script runs with it", () => {
    expect(testCommand(facts(scripts), [E2E], "adds up")).toMatchObject({
      cmd: "npm",
      args: ["run", "test:e2e", "--", E2E, "-t", "adds up"],
    });
  });
  it("otherwise, or where the script ends with something else, the runner itself", () => {
    for (const [project, files] of [
      [scripts, ["src/a.spec.ts"]],
      [scripts, ["src/a.integration.spec.ts"]],
      [scripts, [E2E, "src/a.spec.ts"]],
      [{ test: "jest" }, [E2E]],
      // a folder says nothing about the kind
      [scripts, ["e2e/a.spec.ts"]],
    ] as const)
      expect(testCommand(facts(project), [...files])!.label).toBe(
        `npx jest ${files.join(" ")}`,
      );
  });
});

it("more files than fit are refused, not left out", () => {
  const many = Array.from({ length: 61 }, (_, i) => `src/a${i}.spec.ts`);
  expect(paths(many.slice(0, 60))).toHaveLength(60);
  expect(() => paths(many)).toThrow(/61 files are more than fit/);
});

describe("whether the user wants something to be run", () => {
  it.each([
    "Investigate the failing test test/fee.test.ts and identify the most likely cause.",
    "The orders spec fails since yesterday, why?",
    "fix the 3 failed tests",
    "why are the unit tests red? they are broken",
    "The login test is flaky.",
    "Run the tests again",
  ])("tests: %s", (t) => expect(asked(t, "tests")).toBe(true));
  it.each([
    "Write a test for the price",
    "Explain how the tests are organised",
    "The request fails with a 500, find out why",
    "Implement the feature and explain it",
  ])("no tests: %s", (t) => expect(asked(t, "tests")).toBe(false));
  it("checks: a build that fails", () => {
    expect(asked("the build fails after my change", "checks")).toBe(true);
    expect(asked("the build fails after my change", "tests")).toBe(false);
  });
});
