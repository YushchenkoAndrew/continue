import { expect, it } from "vitest";
import { getBaseToolDefinitions, serializeTool } from "../tools";
import { grepSearchTool } from "../tools/definitions/grepSearch";
import { toolsThatFit } from "./toolBudget";
import { estimateTokens } from "./tokenEstimate";

// what is off until the user turns it on is not in the list
const all = [...getBaseToolDefinitions(), grepSearchTool].filter(
  (t) => t.defaultToolPolicy !== "disabled",
);
const mine = {
  ...all[0],
  function: { name: "my_tool", description: "x".repeat(900), parameters: {} },
};
const tokens = (tools: any[]) =>
  estimateTokens(JSON.stringify(tools.map(serializeTool)));
const names = (r: { tools: { function: { name: string } }[] }) =>
  r.tools.map((t) => t.function.name);

it("from 32K on every tool is offered", () => {
  for (const c of [32_768, 65_536, 131_072])
    expect(toolsThatFit(all, c, tokens, "Fix the bug").left).toEqual([]);
});

it("in 16K what another tool can stand in for goes, never what a change needs", () => {
  const r = toolsThatFit(
    [...all, mine],
    16_384,
    tokens,
    "Fix the total of an order",
  );
  expect(tokens(r.tools)).toBeLessThan(tokens(all) * 0.75);
  expect(names(r)).toEqual(
    expect.arrayContaining([
      "read_file",
      "grep_search",
      "multi_edit",
      "apply_patch",
      "create_new_file",
      "run_tests",
      "run_terminal_command",
      "update_plan",
      "ask_user",
      "get_task_state",
      "save_task_state",
      "prepare_context",
      "find_tests",
      "git_status",
      "git_diff",
      "my_tool",
    ]),
  );
  // the order of what stays is the one from before
  const order = [...all, mine].map((t) => t.function.name);
  expect(names(r)).toEqual(order.filter((n) => names(r).includes(n)));
});

it("what the request is about, or the conversation has used, stays", () => {
  const r = toolsThatFit(
    all,
    16_384,
    tokens,
    "Who changed this line? Then rename getTotal",
    new Set(["web_search"]),
  );
  expect(names(r)).toEqual(
    expect.arrayContaining(["git_blame", "rename_symbol", "web_search"]),
  );
  expect(r.left).toContain("draft_capability");
});
