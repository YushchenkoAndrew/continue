import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import {
  createLedger,
  recordChange,
  recordInspection,
  recordOp,
  setUnknowns,
} from "core/util/taskLedger";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../context/MockIdeMessenger";
import { createMockStore, getEmptyRootState } from "../util/test/mockStore";
import { renderWithProviders } from "../util/test/render";
import {
  resetTaskExecution,
  taskRequestStarted,
  taskView,
} from "../util/taskExecution";
import { TaskActivity, UnfinishedTasks } from "./TaskActivity";

afterEach(resetTaskExecution);

const user = (text: string): any => [
  { message: { id: "m1", role: "user", content: text }, contextItems: [] },
];

describe("TaskActivity", () => {
  it("shows the stage, the avoided repeats and that nothing was verified", async () => {
    const messenger = new MockIdeMessenger();
    messenger.responses["tasks/list"] = {
      workspace: "w",
      repos: [],
      tasks: [],
    };
    messenger.responses["tasks/save"] = { saved: true };
    const state = getEmptyRootState();
    state.session.mode = "agent";
    const store = createMockStore(state, messenger);
    await taskRequestStarted(
      messenger,
      state.session.id,
      user("fix the rounding in totals"),
    );
    const t = taskView.ledger(state.session.id)!;
    for (const f of ["a.ts", "b.ts", "c.ts"])
      recordOp(
        t,
        {
          key: f,
          tool: "read_file",
          target: f,
          status: "ok",
          summary: `${f} lines 1-9`,
          novel: true,
        },
        Date.now(),
      );
    recordChange(
      t,
      { op: "e", tool: "multi_edit", files: ["a.ts"], state: "applied" },
      Date.now(),
    );
    recordInspection(t, "e", { onDisk: false, added: 1, removed: 0 }, 1);
    setUnknowns(t, ["who calls it?"], Date.now());
    t.metrics.reused = 2;
    await renderWithProviders(<TaskActivity />, {
      store: store as any,
      mockIdeMessenger: messenger,
    });
    const box = screen.getByTestId("task-activity");
    expect(box.textContent).toContain("2 repeats avoided");
    await act(async () => fireEvent.click(box.querySelector("button")!));
    expect(box.textContent).toContain("Changeda.ts");
    expect(box.textContent).toContain("not saved: a.ts");
    expect(box.textContent).toContain("open question: who calls it?");
    expect(box.textContent).toContain("nothing was run since the last change");

    const written: string[] = [];
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: { writeText: async (x: string) => void written.push(x) },
    });
    await act(async () => fireEvent.click(screen.getByText("Copy report")));
    vi.unstubAllGlobals();
    expect(written[0]).toContain("Goal: Fix the rounding in totals");
    expect(written[0]).toContain("Calls (executed/asked, time)");
  });
});

describe("UnfinishedTasks", () => {
  it("lists them and selects one for the next message", async () => {
    const messenger = new MockIdeMessenger();
    const task = createLedger({
      id: "t1",
      workspace: "w",
      sessionId: "old",
      request: "Add the supplier export",
      now: Date.now(),
    });
    messenger.responses["tasks/list"] = {
      workspace: "w",
      repos: [],
      tasks: [
        {
          id: "t1",
          request: task.request,
          status: "waiting",
          updatedAt: Date.now(),
          done: 0,
          total: 1,
          files: [],
        },
      ],
    };
    messenger.responses["tasks/load"] = task;
    const store = createMockStore(getEmptyRootState(), messenger);
    const sessionId = (store.getState() as any).session.id;
    await renderWithProviders(<UnfinishedTasks />, {
      store: store as any,
      mockIdeMessenger: messenger,
    });
    await waitFor(() => screen.getByText("Add the supplier export"));
    await act(async () => fireEvent.click(screen.getByText("Continue")));
    expect(taskView.picked(sessionId)).toBe("t1");
    await taskRequestStarted(messenger, sessionId, user("go"));
    expect(taskView.ledger(sessionId)?.id).toBe("t1");
  });
});
