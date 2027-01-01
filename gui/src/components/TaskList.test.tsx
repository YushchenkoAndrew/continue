import { act, fireEvent, screen, within } from "@testing-library/react";
import {
  recordChange,
  recordInspection,
  recordOp,
  recordVerification,
  type TaskLedger,
} from "core/util/taskLedger";
import { currentPart } from "core/util/taskParts";
import { planCreated, settleItem } from "core/util/taskPlan";
import { afterEach, describe, expect, it } from "vitest";
import { MockIdeMessenger } from "../context/MockIdeMessenger";
import { PlanChecklist } from "../pages/gui/ToolCallDiv/PlanChecklist";
import {
  resetTaskExecution,
  taskRequestStarted,
  taskView,
} from "../util/taskExecution";
import { createMockStore, getEmptyRootState } from "../util/test/mockStore";
import { renderWithProviders } from "../util/test/render";
import { TaskActivity } from "./TaskActivity";

afterEach(resetTaskExecution);

let now = 1000;
const work = (t: TaskLedger, file: string, passed = true) => {
  recordOp(
    t,
    {
      key: file,
      tool: "read_file",
      target: file,
      status: "ok",
      summary: file,
      novel: true,
      ref: `E${++t.lastRef}`,
    },
    ++now,
  );
  recordChange(
    t,
    {
      op: `${file}${++now}`,
      tool: "multi_edit",
      files: [file],
      state: "applied",
    },
    now,
  );
  recordInspection(
    t,
    `${file}${now}`,
    { onDisk: true, added: 3, removed: 1 },
    now,
  );
  recordVerification(
    t,
    {
      op: `r${++now}`,
      kind: "tests",
      label: `jest ${file}`,
      passed,
      summary: passed ? "4 passed" : "1 failed, 3 passed",
    },
    now,
  );
};
const finish = (t: TaskLedger, file: string) => {
  work(t, file);
  settleItem(t, { status: "done", note: "the wrong column was read" }, ++now);
};

async function show(message: string, prepare: (t: TaskLedger) => void) {
  const messenger = new MockIdeMessenger();
  messenger.responses["tasks/list"] = { workspace: "w", repos: [], tasks: [] };
  messenger.responses["tasks/save"] = { saved: true };
  const state = getEmptyRootState();
  state.session.mode = "agent";
  const store = createMockStore(state, messenger);
  await taskRequestStarted(
    messenger,
    state.session.id,
    [
      {
        message: { id: "m1", role: "user", content: message },
        contextItems: [],
      },
    ] as any,
    true,
    true,
  );
  const t = taskView.ledger(state.session.id)!;
  prepare(t);
  await renderWithProviders(<TaskActivity />, {
    store: store as any,
    mockIdeMessenger: messenger,
  });
  return { t, box: screen.getByTestId("task-activity") };
}
const row = (id: string) => screen.getByTestId(`task-${id}`);
const click = (el: Element) => act(async () => void fireEvent.click(el));

const REVIEW = `Finance review fixes:

R1. [Blocking] The getter returns the wrong column — src/entity.ts:599

The example 12,345 returns 0.

R2. [Blocking] The rate is rounded — src/rate.ts:3

R3. The dashboard mixes currencies, after R2

R4. [Low] Fixtures ignore overrides`;

describe("the list of tasks", () => {
  it("shows which one is under way, what is done, what waits and why, from the first moment on", async () => {
    const { box } = await show(REVIEW, (t) => {
      finish(t, "src/entity.ts");
      recordOp(
        t,
        {
          key: "x",
          tool: "read_file",
          target: "src/rate.ts",
          status: "ok",
          summary: "",
          novel: true,
        },
        ++now,
      );
      settleItem(
        t,
        {
          status: "blocked",
          note: "nobody says how to round",
          needs: "a rule",
        },
        ++now,
      );
      work(t, "src/factory.ts", false);
    });
    expect(box.textContent).toContain("Finance review fixes");
    expect(box.textContent).toContain("Now R4 · 1/4 completed · 25%");
    expect(row("R1").textContent).toBe(
      "✓R1The getter returns the wrong columnVerified",
    );
    expect(row("R2").textContent).toContain(
      "Blocked: nobody says how to round",
    );
    expect(row("R3").textContent).toContain("Waits for R2 (blocked)");
    expect(row("R4").textContent).toContain("Correcting: its tests fail");
    // what fails now is said without opening anything
    expect(box.textContent).toContain("R4: 1 failed, 3 passed");
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe(
      "25",
    );
  });

  it("a task opens to its words, its changes and its tests", async () => {
    await show(REVIEW, (t) => finish(t, "src/entity.ts"));
    await click(within(row("R1")).getByRole("button"));
    const text = row("R1").textContent!;
    expect(text).toContain("The example 12,345 returns 0.");
    expect(text).toContain("the wrong column was read");
    expect(text).toContain("src/entity.ts (+3 −1)");
    expect(text).toContain("✓ 4 passed");
    await click(within(row("R3")).getAllByRole("button")[0]);
    expect(row("R3").textContent).toContain("AfterR2");
  });

  it("a long list folds what is done and what comes later", async () => {
    const long = Array.from(
      { length: 14 },
      (_, i) => `R${i + 1}: number ${i + 1} is wrong`,
    ).join("\n");
    const { box, t } = await show(long, (x) => {
      for (let i = 1; i < 6; i++) finish(x, `src/${i}.ts`);
    });
    expect(currentPart(t)!.id).toBe("R6");
    expect(box.querySelectorAll("[data-testid^='task-R']")).toHaveLength(4);
    expect(box.textContent).toContain("5 done");
    await click(screen.getByText("5 more to come"));
    expect(box.querySelectorAll("[data-testid^='task-R']")).toHaveLength(9);
  });

  it("at its end it says whether all is done", async () => {
    const { box } = await show("R1: a is wrong\nR2: b is wrong", (t) => {
      finish(t, "src/a.ts");
      finish(t, "src/b.ts");
    });
    expect(box.textContent).toContain("Completed · 2/2 completed · 100%");
  });

  it("and what of it nobody has tested", async () => {
    const { box } = await show("R1: a is wrong\nR2: b is wrong", (t) => {
      finish(t, "src/a.ts");
      recordChange(
        t,
        { op: "x", tool: "multi_edit", files: ["src/b.ts"], state: "applied" },
        ++now,
      );
      settleItem(t, { status: "done", note: "a constant" }, ++now);
      settleItem(t, { status: "done", note: "a constant" }, ++now);
    });
    expect(box.textContent).toContain("Completed, 1 not verified · 2/2");
    expect(row("R2").textContent).toContain("Done, not verified");
  });
});

describe("the note in the chat", () => {
  const card = (name: string, content: string, args = {}) =>
    ({
      toolCallId: "c",
      toolCall: {
        id: "c",
        type: "function",
        function: { name: "update_plan", arguments: "{}" },
      },
      status: "done",
      parsedArgs: args,
      output: [{ name, description: "", content }],
    }) as any;

  it("is the plan once, and then a line for what has ended and what begins", async () => {
    let plan = "";
    await show(REVIEW, (t) => (plan = planCreated(t)));
    const { container, unmount } = await renderWithProviders(
      <PlanChecklist toolCallState={card("Plan", plan)} />,
    );
    expect(container.textContent).toContain("Plan: 4 tasks, one at a time");
    expect(container.textContent).toContain(
      "R3 The dashboard mixes currencies, after R2",
    );
    expect(container.textContent).toContain("Order: R1 → R2 → R3 → R4");
    unmount();
    const { container: note } = await renderWithProviders(
      <PlanChecklist
        toolCallState={card(
          "Task",
          "R1 done and verified (4 passed)\nNow R2 [Blocking] The rate is rounded",
        )}
      />,
    );
    expect(note.textContent).toBe(
      "✓R1 done and verified (4 passed)→Now R2 [Blocking] The rate is rounded",
    );
  });

  it("steps are shown as before", async () => {
    const { container } = await renderWithProviders(
      <PlanChecklist
        toolCallState={card("Plan", "Progress: 1/2\n[x] 1. a\n[ ] 2. b")}
      />,
    );
    expect(container.textContent).toContain("Progress: 1/2");
  });
});
