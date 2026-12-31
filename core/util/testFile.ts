/**
 * Which files are tests, and what they test, by their names. The one place for it: a test that one
 * part knows and another does not leads to "there is no test for this". Used in the chat as well.
 */

/** Between the name of what is tested and the ending: a.test.ts, a.e2e-spec.ts, a.vitest.ts, a_test.go, a.cy.js. */
const MARK =
  /[._-](?:(?:e2e|int(?:egration)?|unit|bench|live)[._-])?(?:tests?|specs?|vitest|cy)(?=\.[a-z]+$)/i;
const FOLDER = /(?:^|\/)(?:tests?|__tests__|specs?|e2e|cypress)\//i;
/** Source sets of Gradle: src/test, src/testIntegration, src/androidTest. */
const GRADLE = /(?:^|\/)src\/(?:test[A-Z]\w*|\w+Test)\//;
const PYTHON = /(?:^|\/)test_[^/]+\.py$/i;
const JVM = /(?:^|\/)\w+(?:Tests?|IT|Spec)\.(?:java|kt|cs|scala|php|swift)$/;
const SOURCE =
  /\.(?:[cm]?[jt]sx?|vue|svelte|py|go|rs|rb|java|kt|cs|scala|php|swift|ex|exs|dart)$/i;

/** By its own name, wherever it is. */
export const hasTestName = (path: string) =>
  MARK.test(path) || PYTHON.test(path) || JVM.test(path);

/** Its name says so, or it is source in a folder of tests (which has helpers and fixtures too). */
export const isTestPath = (path: string) =>
  hasTestName(path) ||
  ((FOLDER.test(path) || GRADLE.test(path)) && SOURCE.test(path));

/** "requests" for requests.e2e-spec.ts, orders.service for orders.service.spec.ts. */
export const testSubject = (path: string): string =>
  (path.split("/").pop() ?? "")
    .replace(MARK, "")
    .replace(/\.[^.]+$/, "")
    .replace(/^test_/i, "")
    .replace(/(?<=\w)(?:Tests?|IT|Spec)$/, "");
