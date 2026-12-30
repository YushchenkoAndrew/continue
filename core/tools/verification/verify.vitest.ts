import { describe, expect, it } from "vitest";
import { ProjectFacts, testCommand } from "./verify";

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
