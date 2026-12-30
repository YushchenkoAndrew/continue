import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { CustomToolInfo } from "core/tools/custom/types";
import { describe, expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../context/MockIdeMessenger";
import { CustomToolsSection } from "../pages/config/components/CustomToolsSection";
import { createMockStore, getEmptyRootState } from "../util/test/mockStore";
import { renderWithProviders } from "../util/test/render";
import { CustomToolApproval } from "./CustomToolApproval";

const tool = (over: Partial<CustomToolInfo>): CustomToolInfo => ({
  path: `/w/.continue/tools/${over.name}.js`,
  uri: `file:///w/.continue/tools/${over.name}.js`,
  source: "workspace",
  language: "JavaScript",
  status: "needs-approval",
  name: "t",
  description: "Does something",
  parameters: { type: "object", properties: { a: { type: "string" } } },
  permissions: [],
  newPermissions: [],
  timeoutMs: 10000,
  changedSinceApproval: false,
  pinned: true,
  hash: "h1",
  runs: 0,
  failures: 0,
  ...over,
});

async function show(ui: JSX.Element, tools: CustomToolInfo[]) {
  const messenger = new MockIdeMessenger();
  const sent: [string, any][] = [];
  const request = messenger.request.bind(messenger);
  messenger.request = (async (type: string, data: any) => {
    if (type === "customTools/list")
      return {
        status: "success",
        content: {
          tools,
          directories: [
            { path: "/home/u/.continue/tools", source: "user", exists: false },
          ],
        },
      };
    if (type.startsWith("customTools/")) {
      sent.push([type, data]);
      if (type === "customTools/decide")
        tools.find((t) => t.path === data.path)!.status = data.approve
          ? "ready"
          : "rejected";
      return data?.name === "taken"
        ? { status: "error", error: "file exists" }
        : { status: "success", content: undefined };
    }
    return request(type as any, data);
  }) as any;
  const post = vi.spyOn(messenger, "post");
  await act(async () => {
    await renderWithProviders(ui, {
      store: createMockStore(getEmptyRootState(), messenger),
      mockIdeMessenger: messenger,
    } as any);
  });
  return { sent, post };
}

describe("the question about a new tool", () => {
  it("names the script and what it wants, one after the other, and sends the answer", async () => {
    const { sent, post } = await show(<CustomToolApproval />, [
      tool({ name: "done", status: "ready" }),
      tool({
        name: "deploy",
        permissions: ["network:api.example.com", "read"],
        newPermissions: ["network:api.example.com"],
      }),
      tool({ name: "plain" }),
    ]);
    const box = await screen.findByTestId("custom-tool-approval");
    expect(box.textContent).toContain("Custom tool asks for more: deploy");
    expect(box.textContent).toContain("/w/.continue/tools/deploy.js");
    expect(box.textContent).toContain("Send requests to api.example.com (new)");
    fireEvent.click(screen.getByText("Read the script"));
    expect(post).toHaveBeenCalledWith("openFile", {
      path: "file:///w/.continue/tools/deploy.js",
    });
    await act(async () => void fireEvent.click(screen.getByText("Approve")));
    expect(sent).toEqual([
      [
        "customTools/decide",
        {
          path: "/w/.continue/tools/deploy.js",
          approve: true,
          permissions: ["network:api.example.com", "read"],
          hash: "h1",
        },
      ],
    ]);
    await waitFor(() =>
      expect(box.textContent).toContain("New custom tool: plain"),
    );
    expect(box.textContent).toContain("Asks for nothing");
    fireEvent.click(screen.getByText("Later"));
    expect(screen.queryByTestId("custom-tool-approval")).toBeNull();
  });
});

describe("the settings", () => {
  it("lists state, problem, permissions, schema and the last run", async () => {
    const { sent } = await show(<CustomToolsSection />, [
      tool({
        name: "count",
        status: "ready",
        permissions: ["read"],
        runs: 3,
        failures: 1,
        changedSinceApproval: true,
        lastRun: {
          at: Date.now(),
          durationMs: 120,
          ok: false,
          error: "no luck (count.js:3)",
          logs: ["hello from the script"],
        },
      }),
      tool({
        name: "broken.js",
        status: "invalid",
        problem: "execute must be a function.",
      }),
    ]);
    const rows = await screen.findAllByTestId("custom-tool");
    expect(rows[0].textContent).toContain("Ready · JavaScript · workspace");
    expect(rows[1].textContent).toContain("execute must be a function.");
    await act(
      async () => void fireEvent.click(rows[0].querySelector("button")!),
    );
    for (const text of [
      "Read files of the workspace",
      "The code changed since you approved it",
      '"type": "object"',
      "3 runs, 1 failed",
      "no luck (count.js:3)",
      "hello from the script",
    ])
      expect(rows[0].textContent).toContain(text);
    await act(
      async () => void fireEvent.click(screen.getAllByText("Reload")[0]),
    );
    expect(sent.at(-1)).toEqual([
      "customTools/reload",
      { path: "/w/.continue/tools/count.js" },
    ]);
  });

  it("creates a tool and shows why it could not", async () => {
    const { sent } = await show(<CustomToolsSection />, []);
    fireEvent.click(
      document.querySelector("svg")!.closest("button") ??
        document.querySelector("svg")!,
    );
    const input = await screen.findByLabelText("Name of the tool");
    fireEvent.change(input, { target: { value: "2bad" } });
    expect(screen.getByText(/A letter first/)).toBeTruthy();
    fireEvent.change(input, { target: { value: "taken" } });
    await act(async () => void fireEvent.click(screen.getByText("Create")));
    expect(sent.at(-1)).toEqual([
      "customTools/create",
      { name: "taken", source: "workspace" },
    ]);
    expect(await screen.findByText("file exists")).toBeTruthy();
  });
});
