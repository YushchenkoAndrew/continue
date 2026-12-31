import { describe, expect, it } from "vitest";

import {
  getBaseToolDefinitions,
  getConfigDependentToolDefinitions,
} from "../tools";
import {
  BUILT_IN_GROUP_NAME,
  BuiltInToolNames as T,
  CLIENT_TOOLS_IMPLS,
} from "../tools/builtIn";
import { needsPlan } from "../tools/approval/registry";
import { findCapabilitiesImpl } from "../tools/implementations/capabilities";
import { callTool } from "../tools/callTool";
import { testIde } from "../database/testIde";
import { ON_DEMAND, toolsThatFit } from "../util/toolBudget";
import {
  ABOUT,
  callText,
  CATEGORIES,
  OPERATIONS,
  operationsOf,
  permissionOf,
  rank,
  toolsAsked,
  toolsFor,
} from "./catalog";

const params: any = {
  rules: [],
  enableExperimentalTools: true,
  isSignedIn: false,
  isRemote: false,
  ide: { getWorkspaceDirs: async () => [], readFile: async () => "" },
};
const all = async () => [
  ...getBaseToolDefinitions(),
  ...(await getConfigDependentToolDefinitions(params)),
];

describe("the catalog is what the tools are", () => {
  it("every operation leads to a tool that is there, with arguments that it takes", async () => {
    const tools = new Map((await all()).map((t) => [t.function.name, t]));
    const names = new Set<string>();
    for (const o of OPERATIONS) {
      expect(names.has(o.name), o.name).toBe(false);
      names.add(o.name);
      const t = tools.get(o.tool);
      expect(t, `${o.name} → ${o.tool}`).toBeDefined();
      const props: any = t!.function.parameters?.properties ?? {};
      for (const [k, v] of Object.entries(o.args ?? {})) {
        expect(props[k], callText(o)).toBeDefined();
        if (props[k].enum) expect(props[k].enum, callText(o)).toContain(v);
      }
      expect(o.does.length, o.name).toBeGreaterThan(10);
      expect(o.category in CATEGORIES).toBe(true);
    }
  });
  it("every `what` of a tool is in it, and every tool that is not always there can be found", async () => {
    for (const t of await all()) {
      const { name, parameters } = t.function;
      if (ON_DEMAND.has(name))
        expect(operationsOf(name).length, name).toBeGreaterThan(0);
      const what: string[] = (parameters as any)?.properties?.what?.enum ?? [];
      if (!operationsOf(name).some((o) => o.args?.what)) continue;
      const known = new Set(operationsOf(name).map((o) => o.args?.what));
      // lists of names only
      const left = what.filter(
        (w) =>
          !known.has(w) &&
          !["schemas", "databases", "runs", "routes"].includes(w),
      );
      expect(left, name).toEqual([]);
    }
  });
  it("what it says about permissions fits what is enforced", async () => {
    for (const t of await all()) {
      const { name } = t.function;
      const p = permissionOf(name);
      if (p === "Read-only") {
        // nothing that changes something may be called harmless
        if (name !== T.RunWorkflow)
          expect(
            t.readonly ||
              (CLIENT_TOOLS_IMPLS as string[]).includes(name) ||
              ABOUT[name] === undefined,
            name,
          ).toBeTruthy();
      } else if (p === "Database write" || p === "External side effects") {
        expect(needsPlan(name), name).toBe(true);
        // whatever the user or a file has set
        expect(
          t.evaluateToolCallPolicy?.("allowedWithoutPermission", {}, {}),
          name,
        ).toBe("allowedWithPermission");
      }
      if (!t.readonly && name !== T.RunWorkflow && ABOUT[name])
        expect(p, `${name} is not read-only`).not.toBe("Read-only");
    }
  });
  it("what needs a yes does nothing without the plan that the user has seen, whoever calls it", async () => {
    for (const t of await all()) {
      const { name } = t.function;
      if (
        !["Database write", "External side effects"].includes(
          permissionOf(name),
        )
      )
        continue;
      const r = await callTool(
        t,
        {
          id: "x",
          type: "function",
          function: {
            name,
            arguments: JSON.stringify(ARGS[name]),
          },
        },
        {
          ide: testIde("/tmp").ide,
          tool: t,
          fetch: () => Promise.reject(new Error("sent")),
          config: { tools: [], selectedModelByRole: {} },
        } as any,
      );
      expect(r.errorMessage, name).toMatch(
        /the user has to approve this first/,
      );
    }
  });
});

/** Enough to get past the check of arguments. */
const ARGS: Record<string, unknown> = {
  [T.ApiRequest]: { url: "http://127.0.0.1:1/" },
  [T.DbWrite]: { statements: [{ sql: "DELETE FROM x" }] },
  [T.DbUseConfig]: { config: ".env" },
};

describe("a search by what one wants to do", () => {
  it.each([
    ["I need to compare two PostgreSQL schemas.", "db_compare_schemas"],
    ["I need to inspect GPU utilization.", "system_check_gpu"],
    [
      "I need to research a library's latest API.",
      "research_find_official_docs",
    ],
    [
      "I need to inspect an API schema and compare it with the implementation.",
      "api_compare_contracts",
    ],
    [
      "find the database configuration of the project",
      "db_discover_project_config",
    ],
    ["write SQL for monthly sales by category", "db_prepare_sql_context"],
    [
      "why is my development environment running slowly",
      "system_get_environment_info",
    ],
    ["trace how authentication works", "project_trace_feature"],
    ["check whether the database matches the entities", "db_find_schema_drift"],
    ["port 3000 already in use", "system_check_ports"],
    ["which commit introduced this bug", "git_find_introducing_commit"],
    ["known vulnerabilities of lodash", "research_find_security_advisories"],
    ["broken links in docs", "document_find_references"],
    ["a test fails sometimes", "test_find_flaky_tests"],
    ["how do customers join orders", "db_find_join_path"],
    ["explain this error stack trace", "debug_trace_error"],
    ["send a POST request to my server", "api_test_request"],
  ])("%s", (query, name) => {
    expect(rank(query)[0]?.op.name).toBe(name);
  });
  it("nothing fits something else, and a search adds few tools", () => {
    expect(rank("xyzzy blah")).toEqual([]);
    expect(rank("")).toEqual([]);
    expect(toolsFor("I need to inspect GPU utilization.")).toEqual([
      T.SystemInspect,
    ]);
    // these work together
    expect(toolsFor("database")).toEqual(
      expect.arrayContaining([
        T.DbConnect,
        T.DbFindConfig,
        T.DbUseConfig,
        T.DbSchematic,
        T.DbQuery,
      ]),
    );
    expect(toolsAsked({ name: "api_compare_contracts" })).toEqual([
      T.ApiInspect,
    ]);
    expect(toolsAsked({ category: "system" })).toEqual([T.SystemInspect]);
    expect(toolsAsked({ name: "nothing" })).toEqual([]);
  });
});

describe("what the model gets to see", () => {
  const ask = async (args: any, tools?: any[]) =>
    (
      await findCapabilitiesImpl(args, {
        ide: testIde("/tmp").ide,
        config: {
          tools: tools ?? (await all()),
          selectedModelByRole: { chat: { contextLength: 65536 } },
        },
      } as any)
    )[0].content;
  it("an answer that can be called at once", async () => {
    const t = await ask({
      query: "inspect an API schema and compare it with the implementation",
    });
    expect(t).toMatch(
      /- api_compare_contracts: .* → api_inspect what="compare"/,
    );
    expect(t).toMatch(/In your list from now on: api_inspect/);
    expect(t.length / 4).toBeLessThan(450);
  });
  it("one in full, with schema, permission and limits", async () => {
    const t = await ask({ name: "db_write" });
    for (const part of [
      /Arguments: \{"type":"object"/,
      /Permission: Database write; the user is asked/,
      /Side effects: changes the database/,
      /Limits: approved every time/,
      /Needs: a connection/,
      /version 8\.5, available/,
    ])
      expect(t).toMatch(part);
    expect(await ask({ name: "system_check_gpu" })).toMatch(
      /Call: system_inspect what="gpu"/,
    );
  });
  it("categories, one category, and only what is available", async () => {
    expect(await ask({})).toMatch(/- system: This computer/);
    expect(await ask({ category: "git" })).toContain(
      "git_find_introducing_commit",
    );
    await expect(ask({ category: "x" })).rejects.toThrow(
      /`category` is one of/,
    );
    // switched off by the user: it is not offered
    const some = (await all()).filter(
      (t) => t.function.name !== T.SystemInspect,
    );
    expect(await ask({ query: "GPU" }, some)).toMatch(
      /Nothing fits "GPU"[^]*draft_capability can make it/,
    );
  });
  it("tools of servers are named with where they are from", async () => {
    const mcp = {
      type: "function",
      group: "jira",
      function: {
        name: "jira_search",
        description: "Search tickets of the tracker",
      },
      readonly: true,
    };
    expect(
      await ask({ query: "search tickets" }, [...(await all()), mcp]),
    ).toMatch(/in your list already:\n- jira_search \[jira\]/);
  });
});

it("a task on code pays nothing for all of this", () => {
  const tools = getBaseToolDefinitions();
  const { tools: list, left } = toolsThatFit(
    tools,
    1_000_000,
    () => 0,
    "Rename the variable in utils.ts",
  );
  expect(left.sort()).toEqual([...ON_DEMAND].sort());
  expect(list.every((t) => t.group === BUILT_IN_GROUP_NAME)).toBe(true);
  // small models keep the way to the rest
  expect(
    toolsThatFit(tools, 8192, (l) => l.length * 200, "x").tools.map(
      (t) => t.function.name,
    ),
  ).toContain(T.FindCapabilities);
});
