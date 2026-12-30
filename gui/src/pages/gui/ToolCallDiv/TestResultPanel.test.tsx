import { act, fireEvent, screen, within } from "@testing-library/react";
import type { ToolCallState } from "core";
import { TestResult } from "core/tools/verification/testResult";
import { describe, expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../../../context/MockIdeMessenger";
import { renderWithProviders } from "../../../util/test/render";
import { ToolCallDiv } from ".";

/** The call as it stands in the chat; nothing is opened or clicked before a test says so. */

const base: TestResult = {
  version: 1,
  status: "passed",
  command: "npx jest src/a.test.ts",
  cwd: "/shop",
  exitCode: 0,
  signal: null,
  startedAt: 0,
  finishedAt: 8400,
  durationMs: 8400,
  runner: "jest",
  counts: { total: 45, passed: 42, failed: 0, skipped: 3 },
  files: [
    {
      file: "src/a.test.ts",
      status: "passed",
      tests: [{ name: "orders › adds", status: "passed" }],
    },
  ],
  failures: [],
  moreFailures: 0,
  stdout: "",
  stderr: "the end of it",
  logId: "abc12",
  parser: { id: "jest-text", version: 1, completeness: "complete" },
  notes: [],
};
const failure = (n: number, more = {}) => ({
  file: "src/a.test.ts",
  suites: ["GET /v1/requests/:id"],
  name: `case ${n}`,
  message: `Expected: ${n}\nReceived: undefined`,
  stack: `at Object.toBe (src/a.test.ts:${n}0:5)`,
  location: { file: "src/a.test.ts", line: n * 10 },
  ...more,
});
const failed: TestResult = {
  ...base,
  status: "failed",
  exitCode: 1,
  counts: { total: 45, passed: 40, failed: 5, skipped: 0 },
  failures: [1, 2, 3, 4, 5].map((n) => failure(n)),
};
const call = (
  testResult: TestResult | undefined,
  status: ToolCallState["status"] = "done",
  id = "c1",
): ToolCallState => ({
  toolCallId: id,
  toolCall: {
    id,
    type: "function",
    function: { name: "run_tests", arguments: "{}" },
  },
  status,
  parsedArgs: { files: ["src/a.test.ts"] },
  output: [
    {
      name: "Verification",
      description: "npx jest",
      content: "npx jest → text for the model",
      testResult,
    },
  ],
});
async function show(calls: ToolCallState[], raw?: string) {
  const messenger = new MockIdeMessenger();
  const request = messenger.request.bind(messenger);
  const asked: string[] = [];
  messenger.request = (async (type: any, data: any) => {
    asked.push(type);
    return type === "tests/rawOutput"
      ? { status: "success", done: true, content: raw }
      : request(type, data);
  }) as any;
  const lines = vi.spyOn(messenger.ide, "showLines").mockResolvedValue();
  const file = vi.spyOn(messenger.ide, "showVirtualFile").mockResolvedValue();
  vi.spyOn(messenger.ide, "getWorkspaceDirs").mockResolvedValue([
    "file:///shop",
  ]);
  await renderWithProviders(
    <ToolCallDiv toolCallStates={calls} historyIndex={1} />,
    { mockIdeMessenger: messenger },
  );
  return { lines, file, asked };
}
const panel = () => screen.getByTestId("test-result");
const click = async (name: string | RegExp, inside = panel()) =>
  act(async () => {
    fireEvent.click(within(inside).getByRole("button", { name }));
  });

describe("at a glance", () => {
  it("passed: sign, words, counts, time, runner and exit code, and no list of tests", async () => {
    const { file, asked } = await show([call(base)]);
    expect(panel().dataset.status).toBe("passed");
    expect(panel()).toHaveAccessibleName("Test result: Tests passed");
    expect(screen.getByTestId("test-counts").textContent).toBe(
      "42 passed · 3 skipped · 45 total",
    );
    expect(panel().textContent).toContain("8.4s");
    expect(panel().textContent).toContain("Jest · exit code 0");
    expect(panel().querySelector("svg")!.getAttribute("class")).toContain(
      "h-4 w-4",
    );
    expect(screen.queryByText("orders › adds")).toBeNull();
    // nothing is opened by itself, and no model is asked
    expect(file).not.toHaveBeenCalled();
    expect(asked.filter((t) => /^(llm|tests)\//.test(t))).toEqual([]);
  });

  it("failed: the first tests with what was expected and received, the rest on demand", async () => {
    await show([call(failed)]);
    expect(panel().dataset.status).toBe("failed");
    expect(screen.getAllByTestId("test-failure")).toHaveLength(3);
    expect(panel().textContent).toContain("Expected: 1");
    expect(panel().textContent).toContain("Received: undefined");
    expect(panel().textContent).not.toContain("at Object.toBe");
    // "the tool ran" is not shown as a success next to it
    expect(screen.queryByLabelText("Completed")).toBeNull();
    await click("Show 2 more failures");
    expect(screen.getAllByTestId("test-failure")).toHaveLength(5);
    await click("Show fewer failures");
    expect(screen.getAllByTestId("test-failure")).toHaveLength(3);
  });

  it.each([
    ["running", "calling", "Tests are running"],
    ["cancelled", "canceled", "Test run stopped"],
    ["timed_out", "done", "Tests timed out"],
    ["no_tests", "done", "No tests found"],
    ["unknown", "done", "Outcome unclear"],
  ] as const)("%s has words of its own", async (status, is, title) => {
    await show([call({ ...base, status, exitCode: null }, is)]);
    expect(panel().textContent).toContain(title);
    expect(panel().textContent).not.toContain("Tests passed");
  });

  it("a run that was stopped does not go on spinning", async () => {
    await show([call({ ...base, status: "running" }, "canceled")]);
    expect(panel().dataset.status).toBe("cancelled");
    expect(panel()).not.toHaveAttribute("aria-busy");
  });

  it("what is not known is said and not counted", async () => {
    await show([
      call({
        ...base,
        status: "failed",
        exitCode: 2,
        runner: null,
        counts: { total: null, passed: null, failed: null, skipped: null },
        files: [],
        parser: { id: "none", version: 1, completeness: "none" },
        notes: ["All tests that ran are reported as passed, but …"],
      }),
    ]);
    expect(screen.queryByTestId("test-counts")).toBeNull();
    expect(panel().textContent).toContain("Test details unavailable");
    expect(panel().textContent).toContain("reported as passed, but");
    expect(panel().textContent).toContain("the end of it");
  });
});

describe("on demand", () => {
  it("a place opens its file at the line, not the output", async () => {
    const { lines, file } = await show([call(failed)]);
    await click("src/a.test.ts:20");
    expect(lines).toHaveBeenCalledWith("file:///shop/src/a.test.ts", 19, 19);
    expect(file).not.toHaveBeenCalled();
  });
  it("a place outside of the workspace is only named", async () => {
    await show([
      call({
        ...failed,
        failures: [
          failure(1, { location: { file: "/usr/lib/x.js", line: 3 } }),
        ],
      }),
    ]);
    expect(panel().textContent).toContain("/usr/lib/x.js:3");
    expect(screen.queryByRole("button", { name: /usr/ })).toBeNull();
  });
  it("stack trace and files open and close, and say so", async () => {
    await show([call({ ...failed, failures: [failure(1)] })]);
    const button = screen.getByRole("button", { name: "Show stack trace" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    await click("Show stack trace");
    expect(panel().textContent).toContain("at Object.toBe");
    await click("Show less");
    expect(panel().textContent).not.toContain("at Object.toBe");
    await click("View details");
    expect(panel().textContent).toContain("orders › adds");
    await click("Hide details");
    expect(panel().textContent).not.toContain("orders › adds");
  });
  it("the raw output is fetched when it is wanted, and can be opened in the editor", async () => {
    const { asked, file } = await show([call(base)], "\u001b[31mALL\u001b[0m");
    expect(asked).not.toContain("tests/rawOutput");
    await click("Raw output");
    expect(screen.getByLabelText("Raw output").textContent).toBe("ALL");
    await click("Open in editor");
    expect(file).toHaveBeenCalledWith("Test output abc12", "ALL");
  });
  it("after a restart there is the end of it, and that is said", async () => {
    await show([call(base)], undefined);
    await click("Raw output");
    expect(panel().textContent).toContain("not kept any more");
    expect(screen.getByLabelText("Raw output").textContent).toBe(
      "the end of it",
    );
  });
});

it("two runs stand for themselves", async () => {
  await show([call(failed, "done", "c1"), call(base, "done", "c2")]);
  const [one, two] = screen.getAllByTestId("test-result");
  expect(one.dataset.status).toBe("failed");
  expect(two.dataset.status).toBe("passed");
  await click("View details", two);
  expect(within(one).queryByText("orders › adds")).toBeNull();
});

it("every control is a button that can be reached with the keyboard", async () => {
  await show([call(failed)]);
  for (const b of within(panel()).getAllByRole("button")) {
    expect(b.tagName).toBe("BUTTON");
    expect(b.tabIndex).toBe(0);
    expect(b.textContent).not.toBe("");
  }
});

it("a call without such a result looks as before", async () => {
  await show([call(undefined)]);
  expect(screen.queryByTestId("test-result")).toBeNull();
  expect(screen.getByLabelText("Completed")).toBeTruthy();
  expect(screen.getByText("Output: 1 line")).toBeTruthy();
});
