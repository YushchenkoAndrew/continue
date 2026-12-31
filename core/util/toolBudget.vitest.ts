import { expect, it } from "vitest";
import { getBaseToolDefinitions, serializeTool } from "../tools";
import { grepSearchTool } from "../tools/definitions/grepSearch";
import { ON_DEMAND, toolsThatFit } from "./toolBudget";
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

const SUBJECT = [...ON_DEMAND].sort();

it("from 32K on every tool is offered but those for a subject of its own", () => {
  for (const c of [32_768, 65_536, 131_072, Infinity])
    expect(
      toolsThatFit(all, c, tokens, "Fix the total of an order").left.sort(),
    ).toEqual(SUBJECT);
});

it.each<[string, string[]]>([
  [
    "Which customers in the database never ordered?",
    ["db_query", "db_write", "data_chart"],
  ],
  [
    "Look into data/orders.csv and find outliers",
    ["data_analyze", "data_query"],
  ],
  ["Compare Prisma and TypeORM, with sources", ["research"]],
  ["Open shop.sqlite", ["db_connect"]],
  [
    "Find how the project represents customers and orders. Connect to the configured database and explain how I should join them",
    ["db_find_config", "db_use_config", "db_project", "db_schematic"],
  ],
  [
    "Trace how authentication works in this project and find the tests that cover it.",
    ["project_inspect"],
  ],
  [
    "Check whether memory, CPU, GPU, or disk pressure is affecting this development environment.",
    ["system_inspect"],
  ],
  ["Compare the openapi file with the controllers", ["api_inspect"]],
  ["Review my changes for regressions", ["git_inspect"]],
  ["Why is this test failing?", ["test_inspect"]],
])("%s", (request, wanted) => {
  const { left } = toolsThatFit(all, 65_536, tokens, request);
  for (const n of wanted) expect(left).not.toContain(n);
});

it("a task on code does not get them for a word it shares with them", () => {
  for (const request of [
    "Add a test for SupplierEventTimelineResponseDto in the supplier module",
    "Refactor the table component and its rows",
    "Fix the TypeORM entity: the relation is not loaded",
    "Why does the query param not arrive in the controller?",
  ])
    expect(
      toolsThatFit(all, 65_536, tokens, request).left.sort(),
      request,
    ).toEqual(SUBJECT);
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
