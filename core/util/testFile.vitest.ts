import { describe, expect, it } from "vitest";
import { hasTestName, isTestPath, testSubject } from "./testFile";

describe("which files are tests", () => {
  it.each([
    ["src/a.test.ts", "a"],
    ["src/a.spec.tsx", "a"],
    ["core/tools/toolArgs.vitest.ts", "toolArgs"],
    ["src/v1/requests/__tests__/requests.e2e-spec.ts", "requests"],
    ["src/orders.service.spec.ts", "orders.service"],
    ["src/a.integration.test.js", "a"],
    ["cypress/login.cy.js", "login"],
    ["pkg/server_test.go", "server"],
    ["tests/test_models.py", "models"],
    ["spec/models/user_spec.rb", "user"],
    ["src/test/java/OrderServiceTest.java", "OrderService"],
    ["src/OrderSpec.kt", "Order"],
  ])("%s tests %s", (file, subject) => {
    expect(hasTestName(file)).toBe(true);
    expect(isTestPath(file)).toBe(true);
    expect(testSubject(file)).toBe(subject);
  });
  it.each([
    "src/latest.ts",
    "src/contest.ts",
    "src/testing.ts",
    "src/inspect.ts",
    "src/specification.ts",
    "src/attestation/index.ts",
    "docs/tests.md",
    "src/greatest/a.ts",
    "test/data.json",
  ])("%s is none", (file) => expect(isTestPath(file)).toBe(false));
  it("a helper in a folder of tests belongs to them, but is no test by its name", () => {
    expect(isTestPath("test/helpers/db.ts")).toBe(true);
    expect(hasTestName("test/helpers/db.ts")).toBe(false);
    expect(isTestPath("app/src/testIntegration/kotlin/Shop.kt")).toBe(true);
    expect(isTestPath("app/src/testing/Shop.kt")).toBe(false);
  });
});
