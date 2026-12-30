import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type {
  CapabilityFacts,
  CapabilityInfo,
  DraftInfo,
} from "core/capabilities/types";
import { expect, it } from "vitest";
import { MockIdeMessenger } from "../context/MockIdeMessenger";
import { CapabilitiesSection } from "../pages/config/components/CapabilitiesSection";
import { ApprovalCard } from "../pages/gui/ToolCallDiv/ApprovalCard";
import { createMockStore, getEmptyRootState } from "../util/test/mockStore";
import { renderWithProviders } from "../util/test/render";

const facts: CapabilityFacts = {
  action: "install",
  what: "tool",
  name: "count_files",
  description: "Counts files of a folder",
  version: "1.1.0",
  from: "1.0.0",
  place: ".continue/tools/count_files/index.js",
  files: [
    {
      path: "index.js",
      uri: "file:///drafts/index.js",
      op: "modify",
      added: 1,
      removed: 1,
      line: 3,
      hunks: [{ old: 3, new: 3, lines: ["-old line", "+new line"] }],
    },
  ],
  permissions: [
    { text: "Read files of the workspace", isNew: false },
    { text: "Send requests to api.example.com", isNew: true },
  ],
  checks: [
    { name: "Script and schema", ok: true },
    { name: "Tests", ok: true, detail: "2 passed" },
  ],
  notes: ["Similar to the tool count_all"],
  parameters: '{"type":"object"}',
};
const cap = (o: Partial<CapabilityInfo>): CapabilityInfo => ({
  kind: "skill",
  name: "e2e",
  scope: "workspace",
  status: "ready",
  description: "How to write e2e tests",
  version: "1.0.0",
  hash: "h1",
  path: "/w/.continue/skills/e2e/SKILL.md",
  uri: "file:///w/.continue/skills/e2e/SKILL.md",
  files: ["SKILL.md", "references/a.md"],
  history: [],
  needs: [],
  ...o,
});

async function show(
  ui: JSX.Element,
  list: object = { capabilities: [], drafts: [] },
  tools: object[] = [],
) {
  const messenger = new MockIdeMessenger();
  const sent: [string, any][] = [];
  const request = messenger.request.bind(messenger);
  messenger.request = (async (type: string, data: any) => {
    if (type.startsWith("capabilities/")) {
      sent.push([type, data]);
      return {
        status: "success",
        content:
          type === "capabilities/list"
            ? list
            : type === "capabilities/plan"
              ? { ...facts, action: data.action, hash: "seen" }
              : type === "capabilities/validate"
                ? facts.checks
                : "ok",
      };
    }
    if (type === "customTools/list")
      return { status: "success", content: { tools, directories: [] } };
    return request(type as any, data);
  }) as any;
  messenger.post = ((type: any, data: any) => sent.push([type, data])) as any;
  const store = createMockStore(getEmptyRootState(), messenger);
  await act(async () => {
    await renderWithProviders(ui, {
      store: store as any,
      mockIdeMessenger: messenger,
    });
  });
  return { sent, store };
}
const did = (sent: [string, any][], type: string) =>
  sent.filter(([t]) => t === type).map(([, d]) => d);

it("the card shows what is installed, what it may do and what was checked", async () => {
  const call: any = {
    toolCallId: "c",
    toolCall: {
      id: "c",
      type: "function",
      function: { name: "change_capability", arguments: "{}" },
    },
    status: "generated",
    parsedArgs: {},
    processedArgs: {},
  };
  const plan: any = {
    id: "p",
    fingerprint: "f",
    tool: "change_capability",
    kind: "capability",
    title: "Update custom tool",
    approve: "Approve & Update",
    run: { by: "capability" },
    shown: {
      capability: facts,
      effects: ["The agent can call it."],
      effectsKnown: true,
      notes: [],
    },
  };
  const { sent } = await show(
    <ApprovalCard
      call={call}
      historyIndex={0}
      waiting={{ for: "plan", plan }}
    />,
  );
  const card = screen.getByTestId("approval-card");
  expect(card).toHaveTextContent("count_files");
  expect(card).toHaveTextContent("1.0.0 → 1.1.0");
  expect(card).toHaveTextContent("new line");
  expect(card).toHaveTextContent("Similar to the tool count_all");
  const may = within(
    screen.getByRole("list", { name: "Permissions" }),
  ).getAllByRole("listitem");
  expect(may.map((l) => l.textContent)).toEqual([
    "Read files of the workspace",
    "Send requests to api.example.com (new)",
  ]);
  expect(card).toHaveTextContent("Passed: Tests · 2 passed");
  const buttons = within(card)
    .getAllByRole("button")
    .map((b) => b.textContent);
  expect(buttons.at(-1)).toBe("Approve & Update");
  expect(buttons).toContain("Reject");
  fireEvent.click(screen.getByText("Review source"));
  expect(did(sent, "openFile")).toEqual([{ path: "file:///drafts/index.js" }]);
});

it("a draft is looked at and then installed as it was seen", async () => {
  const draft: DraftInfo = {
    kind: "tool",
    name: "count_files",
    description: "Counts files",
    version: "1.1.0",
    hash: "x",
    files: ["index.js"],
    path: "/drafts",
    state: "awaiting_approval",
    checks: facts.checks as any,
    updatedAt: 1,
  };
  const { sent } = await show(<CapabilitiesSection />, {
    capabilities: [],
    drafts: [draft],
  });
  fireEvent.click(await screen.findByText("Review & install"));
  const box = await screen.findByTestId("capability-confirm");
  expect(box).toHaveTextContent("Send requests to api.example.com");
  expect(did(sent, "capabilities/apply")).toEqual([]);
  fireEvent.click(within(box).getByText("Approve & Install"));
  await waitFor(() =>
    expect(did(sent, "capabilities/apply")).toEqual([
      { action: "install", kind: "tool", name: "count_files", hash: "seen" },
    ]),
  );
});

it("a draft that is not ready cannot be installed; the list is searched; removing is asked about", async () => {
  const { sent } = await show(<CapabilitiesSection />, {
    capabilities: [
      cap({
        history: [
          { version: "0.9.0", hash: "h0", at: 1, action: "install" },
          { version: "1.0.0", hash: "h1", at: 2, action: "update" },
        ],
      }),
      cap({
        kind: "workflow",
        name: "bug-to-test",
        description: "Steps",
        path: "/w/b.yaml",
      }),
    ],
    drafts: [
      {
        kind: "skill",
        name: "broken",
        description: "",
        version: "",
        hash: "x",
        files: [],
        path: "",
        state: "validation_failed",
        checks: [{ name: "Header", ok: false, detail: "name is missing" }],
        updatedAt: 1,
      } satisfies DraftInfo,
    ],
  });
  expect(await screen.findByText("broken")).toBeInTheDocument();
  expect(screen.queryByText("Review & install")).toBeNull();
  expect(screen.getByText(/name is missing/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText(/^Search/), {
    target: { value: "e2e tests" },
  });
  expect(screen.queryByText("bug-to-test")).toBeNull();
  const row = screen.getByTestId("capability-skill");
  fireEvent.click(within(row).getByRole("button", { expanded: false }));
  fireEvent.click(within(row).getByText("0.9.0"));
  await waitFor(() =>
    expect(did(sent, "capabilities/plan")).toEqual([
      { action: "revert", kind: "skill", name: "e2e", version: "0.9.0" },
    ]),
  );
  fireEvent.click(await screen.findByText("Cancel"));
  fireEvent.click(within(row).getByText("Remove"));
  await screen.findByTestId("capability-confirm");
  expect(did(sent, "capabilities/apply")).toEqual([]);
});

it("a tool stands in one list, with its tests, versions and removal", async () => {
  const tool = cap({
    kind: "tool",
    name: "count_files",
    path: "/w/.continue/tools/count_files/index.js",
    version: "1.1.0",
    history: [{ version: "1.0.0", hash: "h0", at: 1, action: "install" }],
  });
  const { sent } = await show(
    <CapabilitiesSection />,
    { capabilities: [tool], drafts: [] },
    [
      {
        name: "count_files",
        description: "Counts files",
        path: tool.path,
        uri: `file://${tool.path}`,
        source: "workspace",
        status: "ready",
        language: "JavaScript",
        permissions: ["read"],
        newPermissions: [],
        timeoutMs: 1000,
        runs: 0,
        failures: 0,
      },
    ],
  );
  expect(await screen.findAllByText("count_files")).toHaveLength(1);
  const row = screen.getByTestId("custom-tool");
  fireEvent.click(await within(row).findByText("Run its tests"));
  await within(row).findByText(/2 passed/);
  fireEvent.click(within(row).getByText("1.0.0"));
  const box = await within(row).findByTestId("capability-confirm");
  fireEvent.click(within(box).getByText("Go back to this version"));
  await waitFor(() =>
    expect(did(sent, "capabilities/apply")).toEqual([
      {
        action: "revert",
        kind: "tool",
        name: "count_files",
        version: "1.0.0",
        hash: "seen",
      },
    ]),
  );
});
