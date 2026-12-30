import { act, fireEvent, screen, within } from "@testing-library/react";
import type { ChatHistoryItem, ToolCallState } from "core";
import type {
  ExecutionPlan,
  FileChange,
  ShownCommand,
} from "core/tools/approval/plan";
import { describe, expect, it, vi } from "vitest";
import { ToolCallDiv } from ".";
import { MockIdeMessenger } from "../../../context/MockIdeMessenger";
import { useAppSelector } from "../../../redux/hooks";
import {
  newSession,
  setActive,
  updateApplyState,
} from "../../../redux/slices/sessionSlice";
import { setToolPolicy } from "../../../redux/slices/uiSlice";
import { setupStore } from "../../../redux/store";
import { addAndSelectMockLlm } from "../../../util/test/config";
import { renderWithProviders } from "../../../util/test/render";

/** The card as it stands in the chat while a call waits for the user. */

const FILE = "src/v1/requests/__tests__/requests.e2e-spec.ts";
const base: ExecutionPlan = {
  id: "plan-1",
  fingerprint: "f1",
  approve: "Approve & Run",
  tool: "run_tests",
  toolCallId: "c1",
  kind: "tests",
  title: "Run tests",
  run: {
    by: "argv",
    cmd: "npx",
    args: ["jest", FILE, "-t", "output field answer format"],
    cwd: "/home/me/focal-api",
    runner: "jest",
    label: `npx jest ${FILE} -t "output field answer format"`,
  },
  shown: {
    command: `npx jest ${FILE} -t "output field answer format"`,
    cwd: "focal-api/",
    env: ["CI=1"],
    runner: "Jest",
    scope: "One e2e test file, only tests that match the filter",
    targets: [FILE],
    filter: "output field answer format",
    project: "focal-api",
    effects: ["Writes no new snapshots (it runs with CI=1)"],
    effectsKnown: false,
    notes: [],
  },
};
const withShown = (shown: object, more: object = {}) =>
  ({ ...base, ...more, shown: { ...base.shown, ...shown } }) as ExecutionPlan;
const shellPlan = (command: string, shown: object = {}): ExecutionPlan => ({
  id: "plan-s",
  fingerprint: "fs",
  approve: "Approve & Run",
  tool: "run_terminal_command",
  toolCallId: "c1",
  kind: "shell",
  title: "Execute command",
  run: { by: "shell", command, cwd: "/home/me/app", waitForCompletion: true },
  shown: {
    command,
    cwd: "app/",
    effects: [],
    effectsKnown: false,
    notes: [],
    ...shown,
  },
});

const call = (
  plan: ExecutionPlan | undefined,
  more: Partial<ToolCallState> = {},
): ToolCallState => ({
  toolCallId: "c1",
  toolCall: {
    id: "c1",
    type: "function",
    function: { name: plan?.tool ?? "other_tool", arguments: "{}" },
  },
  status: "generated",
  parsedArgs: { files: [FILE], name: "output field answer format" },
  processedArgs: plan && { plan },
  ...more,
});

async function show(state: ToolCallState, said = "") {
  const messenger = new MockIdeMessenger();
  const request = messenger.request.bind(messenger);
  const asked: [string, any][] = [];
  messenger.request = (async (type: any, data: any) => {
    asked.push([type, data]);
    return type === "tools/call"
      ? new Promise(() => undefined) // goes on running
      : request(type, data);
  }) as any;
  const stream = vi.spyOn(messenger, "llmStreamChat" as any);
  const history = [
    { message: { id: "u", role: "user", content: "Run it" }, contextItems: [] },
    {
      message: { id: "a", role: "assistant", content: said },
      contextItems: [],
      toolCallStates: [state],
    },
  ] as unknown as ChatHistoryItem[];
  const store = setupStore({ ideMessenger: messenger });
  const posts: [string, any][] = [];
  const post = messenger.post.bind(messenger);
  messenger.post = ((type: any, data: any) => {
    posts.push([type, data]);
    return post(type, data);
  }) as any;
  const { unmount } = await renderWithProviders(<Live />, {
    mockIdeMessenger: messenger,
    store,
  });
  // after the start: what waited when the window was closed is not waiting any more
  await act(
    async () =>
      void store.dispatch(
        newSession({
          sessionId: "one",
          title: "t",
          workspaceDirectory: "",
          history,
        }),
      ),
  );
  await act(async () => addAndSelectMockLlm(store, messenger));
  const status = () =>
    store.getState().session.history[1].toolCallStates![0].status;
  const posted = () => posts.filter(([t]) => /^edit\/|Diff$/.test(t));
  return { asked, stream, status, store, messenger, posted, unmount };
}
/** The call as the chat has it at any moment. */
function Live() {
  const calls = useAppSelector((s) => s.session.history[1]?.toolCallStates);
  return calls ? <ToolCallDiv toolCallStates={calls} historyIndex={1} /> : null;
}
const card = () => screen.getByTestId("approval-card");
const text = () => card().textContent!;
const button = (name: string | RegExp) =>
  within(card()).getByRole("button", { name });
const click = (name: string | RegExp) =>
  act(async () => void fireEvent.click(button(name)));
const runs = (asked: [string, any][]) =>
  asked.filter(([t]) => t === "tools/call");

describe("a test run", () => {
  it("says what runs, on what, where, why and with which impact, in words", async () => {
    await show(call(base, { purpose: "Check the new output field" }));
    expect(screen.getByTestId("approval-command").textContent).toBe(
      (base.shown as ShownCommand).command,
    );
    for (const part of [
      "Run tests · Jest · One e2e test file, only tests that match the filter",
      "Awaiting approval",
      `Target${FILE}`,
      "Filteroutput field answer format",
      "Directory: focal-api/",
      "PurposeCheck the new output field",
      "ImpactWrites no new snapshots",
      "Side effects not fully known",
    ])
      expect(text()).toContain(part);
    // from top to bottom: title, target, purpose, impact, answers
    const order = [
      "Run tests",
      "npx jest",
      "Purpose",
      "Impact",
      "Reject",
      "Approve & Run",
    ].map((t) => text().indexOf(t));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("no JSON, no names of parameters, no empty rows", async () => {
    await show(
      call(withShown({ targets: undefined, filter: undefined, effects: [] })),
    );
    expect(text()).not.toMatch(/\["|"\]|\bfiles\b|undefined|null/);
    expect(text()).not.toMatch(/Target|Filter/);
    for (const dd of card().querySelectorAll("dd"))
      expect(dd.textContent).not.toBe("");
  });

  it("purpose: of the call, else the last words, else a neutral sentence", async () => {
    const one = await show(
      call(base),
      "The test is written.\n\nNow I run it once.",
    );
    expect(text()).toContain("PurposeNow I run it once.");
    one.unmount();
    await show(call(base));
    expect(text()).toContain(
      "PurposeRequested by the agent to verify the current changes.",
    );
  });

  it("an unknown runner and what the command leaves out are said", async () => {
    await show(
      call(
        withShown({
          runner: 'Not recognised (script "test")',
          scope: "Everything the script runs",
          targets: undefined,
          notes: ['The filter "adds" is not used.'],
          scripts: [{ name: "test", text: "./all.sh" }],
        }),
      ),
    );
    expect(text()).toContain('Not recognised (script "test")');
    expect(text()).toContain("> test: ./all.sh");
    expect(text()).toContain('The filter "adds" is not used.');
  });

  it("something that changed after it was shown says so", async () => {
    await show(
      call(base, { processedArgs: { plan: base, planChanged: true } }),
    );
    expect(within(card()).getByRole("status").textContent).toContain(
      "Nothing was run",
    );
  });
});

describe("other actions of core", () => {
  it("a shell command, with hidden values that can be looked at", async () => {
    await show(
      call(
        shellPlan("PGPASSWORD=hunter22 psql && rm -rf dist", {
          command: "PGPASSWORD=••• psql && rm -rf dist",
          masked: 1,
          effects: ["Works on a database (psql)", "Deletes files (rm)"],
        }),
      ),
    );
    expect(text()).toContain("Execute command");
    expect(text()).toContain("Deletes files (rm)");
    expect(text()).toContain("The agent gave no reason.");
    expect(text()).not.toContain("hunter22");
    await click(/1 value is hidden/);
    expect(screen.getByTestId("approval-command").textContent).toContain(
      "hunter22",
    );
  });

  it("a commit: action, message, branch and every file with what happens to it", async () => {
    const plan = {
      ...shellPlan('git commit -m "Add format test"'),
      kind: "git",
      title: "Git operation",
      shown: {
        ...shellPlan('git commit -m "Add format test"').shown,
        effects: ["Adds a commit to the branch"],
        git: {
          actions: ["Create commit"],
          branch: "main",
          message: "Add format test",
          files: [{ path: "src/a.ts" }, { path: "src/old.ts", op: "deleted" }],
          review: true,
        },
      },
    } as ExecutionPlan;
    const { messenger, unmount } = await show(call(plan));
    expect(text()).not.toContain("Message"); // it is in the command
    for (const part of [
      "Git operation · Create commit",
      'git commit -m "Add format test"',
      "Branch: (main)",
      "D src/old.ts (deleted)",
      "M src/a.ts",
      "Adds a commit to the branch",
    ])
      expect(text()).toContain(part);
    const file = vi.spyOn(messenger.ide, "showVirtualFile").mockResolvedValue();
    vi.spyOn(messenger.ide, "getDiff").mockResolvedValue(["+ x"]);
    await click("Review changes");
    expect(file).toHaveBeenCalledWith(expect.any(String), "+ x");
    expect(card()).toBeTruthy(); // looking decides nothing
    unmount();
    const git = { ...(plan.shown as any).git, message: "One\n\nTwo" };
    await show(
      call({ ...plan, shown: { ...plan.shown, git } } as ExecutionPlan),
    );
    expect(text()).toContain("MessageOne\n\nTwo");
  });

  it("an installation: packages, versions as far as they are given, manager and files", async () => {
    const plan = {
      ...shellPlan("npm install -D jest-extended zod@3"),
      kind: "install",
      title: "Install dependencies",
      approve: "Approve & Install",
      shown: {
        ...shellPlan("npm install -D jest-extended zod@3").shown,
        effects: ["Changes package.json, package-lock.json and node_modules"],
        install: {
          manager: "npm",
          dev: true,
          packages: [{ name: "jest-extended" }, { name: "zod", version: "3" }],
        },
      },
    } as ExecutionPlan;
    await show(call(plan));
    expect(text()).toContain("jest-extended (version not given)");
    expect(text()).toContain("zod@3");
    expect(text()).toContain("npm · development dependency");
    expect(text()).toContain("Changes package.json, package-lock.json");
    expect(button("Approve & Install")).toBeTruthy();
  });

  it("a new file: path, size, a preview that asks nobody, and its own answer", async () => {
    const plan = {
      id: "plan-c",
      fingerprint: "fc",
      tool: "create_new_file",
      toolCallId: "c1",
      kind: "create",
      title: "Create file",
      approve: "Create file",
      run: { by: "create", uri: "file:///a/src/h.ts", sha: "0" },
      shown: {
        path: "src/h.ts",
        lines: 45,
        effects: ["Writes one new file. No file is replaced."],
        effectsKnown: true,
        notes: [],
      },
    } as ExecutionPlan;
    const { messenger, asked } = await show(
      call(plan, {
        parsedArgs: { filepath: "src/h.ts", contents: "const a = 1;\nb();\n" },
      }),
    );
    expect(text()).toContain("Create file · 45 lines");
    expect(text()).toContain("src/h.ts (new)+2");
    expect(
      within(card()).getByRole("group", { name: "Change of src/h.ts" })
        .textContent,
    ).toBe("1+added: const a = 1;2+added: b();");
    expect(text()).not.toContain("not fully known");
    const file = vi.spyOn(messenger.ide, "showVirtualFile").mockResolvedValue();
    await click("Preview file");
    expect(file).toHaveBeenCalledWith(
      "New file src/h.ts",
      "const a = 1;\nb();\n",
    );
    expect(runs(asked)).toHaveLength(0);
  });
});

describe("a tool nothing is known about", () => {
  it("shows its arguments to be read, and does not guess what it does", async () => {
    await show(
      call(undefined, {
        parsedArgs: {
          projectKey: "SHOP",
          labels: ["bug", "api"],
          dryRun: false,
          nothing: null,
          empty: [],
          fields: { assignee: { name: "ann" }, apiToken: "abcdef123456" },
        },
      }),
    );
    expect(text()).toContain("Use tool: other_tool");
    expect(text()).toContain("Project keySHOP");
    expect(text()).toContain("• bug\n• api");
    expect(text()).toContain("Dry runno");
    expect(text()).toContain("Assignee:\n  Name: ann");
    expect(text()).toContain("Api token: •••");
    expect(text()).not.toMatch(/[{}[\]]|abcdef|Nothing\b|Empty/);
    expect(text()).toContain(
      "Not known: the tool does not say what it changes.",
    );
  });
});

describe("an edit in review", () => {
  const change = (
    path: string,
    more: Partial<FileChange> = {},
  ): FileChange => ({
    path,
    uri: `file:///a/${path}`,
    op: "modify",
    added: 8,
    removed: 2,
    line: 12,
    ...more,
  });
  const edit = (changes: FileChange[], more: object = {}) =>
    call(undefined, {
      status: "calling",
      toolCall: {
        id: "c1",
        type: "function",
        function: { name: "apply_patch", arguments: "{}" },
      },
      processedArgs: { proposal: changes, ...more },
    });

  it("one file: path, counts, the diff at its first change, accept", async () => {
    const { messenger, store, posted } = await show(edit([change("src/a.ts")]));
    expect(screen.queryByTestId("approval-card")).toBeNull(); // the editor is not ready
    const state = {
      streamId: "s1",
      toolCallId: "c1",
      filepath: "file:///a/src/a.ts",
    };
    await act(
      async () =>
        void store.dispatch(updateApplyState({ ...state, status: "done" })),
    );
    expect(text()).toContain("Edit file");
    expect(text()).toContain("Edit file · 1 file · 8 additions · 2 deletions");
    expect(text()).toContain("src/a.ts+8 −2");
    const lines = vi.spyOn(messenger.ide, "showLines").mockResolvedValue();
    await click("Review diff");
    expect(lines).toHaveBeenCalledWith("file:///a/src/a.ts", 11, 11);
    await click("Accept");
    expect(posted()).toEqual([
      ["acceptDiff", { filepath: "file:///a/src/a.ts", streamId: "s1" }],
    ]);
  });

  it("several files: all of them counted, new and deleted ones named and never folded away", async () => {
    const many = Array.from({ length: 9 }, (_, i) => change(`src/${i}.ts`));
    const { posted, status } = await show(
      edit(
        [
          ...many,
          change("src/new.ts", { op: "create", removed: 0 }),
          change("src/gone.ts", { op: "delete", added: 0 }),
        ],
        { awaiting: true },
      ),
    );
    expect(text()).toContain("Modify files");
    expect(text()).toContain(
      "11 files · 1 new · 1 deleted · 80 additions · 20 deletions",
    );
    expect(text()).toContain("src/new.ts (new)");
    expect(text()).toContain("src/gone.ts (deleted)");
    expect(text()).not.toContain("src/8.ts");
    await click("Show 5 more of 11 files");
    expect(text()).toContain("src/8.ts");
    await click("Review changes");
    await click("Reject");
    expect(posted()).toEqual([
      ["edit/review", { toolCallId: "c1" }],
      ["edit/decide", { toolCallId: "c1", accept: false }],
    ]);
    expect(status()).toBe("canceled");
    expect(screen.queryByTestId("approval-card")).toBeNull();
  });

  it("the changed lines are there, with their numbers; long ones open", async () => {
    const lines = [" same", "-old", ...Array(20).fill("+new"), " end"];
    await show(
      edit(
        [
          change("src/a.ts", { hunks: [{ old: 7, new: 9, lines }], left: 5 }),
          change("src/b.ts", { hunks: [{ old: 1, new: 1, lines: ["+x"] }] }),
        ],
        { awaiting: true },
      ),
    );
    const of = (f: string) =>
      within(card()).queryByRole("group", { name: `Change of ${f}` });
    expect(of("src/a.ts")!.textContent).toMatch(
      /^9same8-removed: old10\+added: new/,
    );
    expect(of("src/a.ts")!.children).toHaveLength(12);
    await click("Show 11 more lines");
    expect(of("src/a.ts")!.children).toHaveLength(23);
    expect(text()).toContain("5 more changed lines in the diff");
    expect(of("src/b.ts")).toBeTruthy();
    await click(/^src\/b\.ts/);
    expect(of("src/b.ts")).toBeNull();
    // what the agent sent is not needed next to that
    expect(text()).not.toContain("what the agent sent");
  });

  it("an edit that is allowed does not ask", async () => {
    const { store } = await show(edit([change("src/a.ts")]));
    await act(async () => {
      store.dispatch(
        setToolPolicy({
          toolName: "apply_patch",
          policy: "allowedWithoutPermission",
        }),
      );
      store.dispatch(
        updateApplyState({ streamId: "s1", toolCallId: "c1", status: "done" }),
      );
    });
    expect(screen.queryByTestId("approval-card")).toBeNull();
  });
});

describe("long parts and small panels", () => {
  it("long lists and long commands open and close, and say how much there is", async () => {
    const targets = Array.from({ length: 9 }, (_, i) => `src/${i}.spec.ts`);
    const command = `npx jest ${targets.join(" ").repeat(5)}`;
    await show(call(withShown({ targets, command })));
    expect(within(card()).queryByText("src/8.spec.ts")).toBeNull();
    expect(button("Show 4 more of 9 files").getAttribute("aria-expanded")).toBe(
      "false",
    );
    await click("Show 4 more of 9 files");
    expect(within(card()).getByText("src/8.spec.ts")).toBeTruthy();
    const block = screen.getByTestId("approval-command");
    expect(block.textContent).toBe(command); // cut off only for the eye
    expect(block.className).toContain("max-h-24");
    await click(/Show the whole command/);
    expect(block.className).not.toContain("max-h-24");
  });

  it("nothing has a fixed width that a narrow panel cannot hold, or a colour of its own", async () => {
    await show(call(base));
    const classes = [card(), ...card().querySelectorAll("*")]
      .map((e) => e.getAttribute("class") ?? "")
      .join(" ");
    expect(classes).not.toMatch(
      /whitespace-nowrap|\bmin-w-\[(?:[1-9]\d)rem|(?:text|bg)-(?:red|green|yellow|gray)-\d/,
    );
  });

  it("the title says to a screen reader that an answer is needed, and all answers are buttons", async () => {
    await show(call(base));
    expect(
      screen.getByRole("region", { name: "Approval needed: Run tests" }),
    ).toBe(card());
    for (const name of ["Approve & Run", "Reject", "More details"])
      expect(button(name).tagName).toBe("BUTTON");
  });
});

describe("deciding", () => {
  it("no is the first answer, on the left, and yes the last, on the right", async () => {
    const names = () => {
      const all = within(card()).getAllByRole("button");
      return all.slice(-3).map((b) => b.textContent);
    };
    const one = await show(call(base));
    expect(names().slice(1)).toEqual(["Reject", "Approve & Run"]);
    expect(button("Reject").nextElementSibling!.className).toContain("flex-1");
    one.unmount();
    await show(
      call(undefined, {
        status: "calling",
        toolCall: {
          id: "c1",
          type: "function",
          function: { name: "apply_patch", arguments: "{}" },
        },
        processedArgs: {
          awaiting: true,
          proposal: [{ path: "a", uri: "file:///a", op: "modify" }],
        },
      }),
    );
    expect(names()).toEqual(["Reject", "Review diff", "Accept"]);
  });

  it("the button runs the plan that is shown, once, however often it is clicked", async () => {
    const { asked, status } = await show(call(base));
    const b = button("Approve & Run");
    await act(async () => {
      fireEvent.click(b);
      fireEvent.click(b);
    });
    await act(async () => void fireEvent.click(b));
    await vi.waitFor(() => expect(runs(asked).length).toBeGreaterThan(0));
    expect(runs(asked)).toHaveLength(1);
    expect(runs(asked)[0][1].approval).toEqual({
      planId: "plan-1",
      fingerprint: "f1",
    });
    expect(status()).toBe("calling");
  });

  it("Reject runs nothing, and a click on the other button after it does nothing either", async () => {
    const { asked, status } = await show(call(base));
    const b = button("Approve & Run");
    await click("Reject");
    await act(async () => void fireEvent.click(b));
    expect(status()).toBe("canceled");
    expect(runs(asked)).toHaveLength(0);
  });

  it("showing and opening things asks no model", async () => {
    const { asked, stream } = await show(call(base));
    await click("More details");
    expect(text()).toContain("/home/me/focal-api");
    expect(asked.filter(([t]) => t.startsWith("llm/"))).toEqual([]);
    expect(stream).not.toHaveBeenCalled();
  });

  it("a call that is about to run by itself does not show a question", async () => {
    const { store } = await show(call(base));
    await act(async () => {
      store.dispatch(
        setToolPolicy({
          toolName: "run_tests",
          policy: "allowedWithoutPermission",
        }),
      );
      store.dispatch(setActive());
    });
    expect(screen.queryByTestId("approval-card")).toBeNull();
  });
});
