import { screen, waitFor } from "@testing-library/dom";
import type { TaskDetail } from "core/edit/journal/types";
import { describe, expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../../context/MockIdeMessenger";
import { renderWithProviders } from "../../util/test/render";
import TasksPage from "./index";

const op = (id: string, extra: object) => ({
  id,
  type: "modify" as const,
  uri: `file:///w/${id}.ts`,
  path: `src/${id}.ts`,
  status: "applied" as const,
  description: "Edit",
  time: Date.now(),
  hunks: [],
  ...extra,
});

const task: TaskDetail = {
  v: 1,
  id: "s:u",
  description: "Improve supplier event timeline",
  source: "agent",
  workspaces: ["file:///w"],
  createdAt: Date.now(),
  updatedAt: Date.now(),
  finishedAt: Date.now(),
  files: ["src/one.ts"],
  operations: 2,
  counts: {
    applied: 1,
    rejected: 0,
    failed: 0,
    conflicted: 1,
    reverted: 0,
  },
  notes: [],
  ops: [
    op("one", {}),
    op("two", { status: "conflicted", note: "original-changed" }),
  ],
};

function messenger() {
  const m = new MockIdeMessenger();
  m.responses["history/list"] = [];
  m.responses["taskHistory/list"] = [task];
  m.responses["taskHistory/get"] = task;
  m.responses["taskHistory/revert"] = {
    status: "partial",
    reverted: [{ opId: "one", path: "src/one.ts" }],
    conflicts: [{ opId: "two", path: "src/two.ts", reason: "edited since" }],
    damaged: [],
    message: "Reverted 1 of 2 changes.",
  };
  return m;
}

describe("task history page", () => {
  it("lists tasks and never calls a task with a conflict completed", async () => {
    await renderWithProviders(<TasksPage />, {
      mockIdeMessenger: messenger(),
    });
    const row = await screen.findByTestId("task-row");
    expect(row.textContent).toContain("Improve supplier event timeline");
    expect(row.textContent).toContain("1 file changed, 2 operations");
    expect(row.textContent).toContain("Has problems");
  });

  it("is usable from the keyboard: open, diff, revert, back", async () => {
    const m = messenger();
    const post = vi.spyOn(m, "post");
    const request = vi.spyOn(m, "request");
    const { user } = await renderWithProviders(<TasksPage />, {
      mockIdeMessenger: m,
    });
    (await screen.findByTestId("task-row")).focus();
    await user.keyboard("{Enter}");
    const rows = await screen.findAllByTestId("task-operation");
    expect(rows[0].textContent).toContain("Applied");
    expect(rows[1].textContent).toContain("Proposed, conflicted");
    expect(rows[1].textContent).toContain("the code to change had been edited");
    // only what reached the file can be reverted
    expect(screen.getAllByRole("button", { name: "Revert" })).toHaveLength(1);

    screen.getAllByRole("button", { name: "Diff" })[0].focus();
    await user.keyboard("{Enter}");
    expect(post).toHaveBeenCalledWith("taskHistory/openDiff", {
      taskId: "s:u",
      opId: "one",
    });

    screen.getByRole("button", { name: "Revert task" }).focus();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain(
        "src/two.ts: edited since",
      ),
    );
    expect(request).toHaveBeenCalledWith("taskHistory/revert", {
      taskId: "s:u",
      opIds: undefined,
    });

    await user.keyboard("{Escape}");
    expect(await screen.findByTestId("task-row")).toBeInTheDocument();
  });

  it("asks for the filtered list", async () => {
    const m = messenger();
    const request = vi.spyOn(m, "request");
    const { user } = await renderWithProviders(<TasksPage />, {
      mockIdeMessenger: m,
    });
    await user.selectOptions(
      screen.getByLabelText("Filter by status"),
      "reverted",
    );
    await user.selectOptions(
      screen.getByLabelText("Filter by workspace"),
      "all",
    );
    await user.type(screen.getByLabelText("Search tasks"), "time");
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("taskHistory/list", {
        query: "time",
        status: "reverted",
        allWorkspaces: true,
      }),
    );
  });
});
