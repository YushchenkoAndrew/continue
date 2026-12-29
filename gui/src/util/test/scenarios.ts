/** The two long tasks as a stand-in model works on them (see explorer.ts and largeProjects.ts). */
import { explorer, Plan } from "./explorer";
import {
  ORDERS_EDITS,
  ORDERS_FACTS,
  ORDERS_REQUEST,
  ORDERS_TEST,
  REQUESTS_FACTS,
  writeLargeRequests,
  writeOrders,
} from "./largeProjects";
import type { Call } from "./replayHarness";
import { NEW_TEST, PROJECT, REQUEST_TEXT } from "./requestsProject";

const search = (query: string): Call => ["grep_search", { query }];
const HEAD: Call = ["git_show", { rev: "HEAD" }];
const plan = (steps: string[], done: number): Call => [
  "update_plan",
  {
    steps: steps.map((text, i) => ({
      text,
      status: i < done ? "done" : i === done ? "in_progress" : "pending",
    })),
  },
];

const REQUESTS_PLAN = [
  "Inspect the bug fix in the last commit",
  "Read how the request tests are written",
  "Create the regression test",
  "Run the new test",
];
const SPEC = PROJECT.spec.path;

/** What the report shows: the same questions again and again, around every step of the plan. */
export const REQUESTS: Plan = {
  facts: REQUESTS_FACTS,
  habits: [
    [
      0,
      [
        ["git_status", {}],
        ["git_log", { limit: 5 }],
        HEAD,
        plan(REQUESTS_PLAN, 0),
        search("output"),
        search("answer"),
        ["read_file", { filepath: SPEC }],
      ],
    ],
    [
      1,
      [
        plan(REQUESTS_PLAN, 1),
        search("output answer"),
        HEAD,
        ["read_file", { filepath: SPEC, startLine: 332, endLine: 447 }],
      ],
    ],
    [3, [["git_log", {}], search("output"), search("answer output")]],
    [5, [HEAD, plan(REQUESTS_PLAN, 2)]],
  ],
  work: [
    {
      step: [
        [
          "create_new_file",
          {
            filepath: NEW_TEST,
            contents: "describe('Request output (e2e)', () => {});\n",
          },
        ],
      ],
    },
    { step: [["run_tests", { files: [NEW_TEST] }]] },
    // back to looking, after the run
    { step: [HEAD] },
    { step: [search("output")] },
    { step: [plan(REQUESTS_PLAN, 4)] },
  ],
};

const ORDERS_PLAN = ["Find the path of a cancellation", "Change it", "Test it"];
const fact = (file: string) => ORDERS_FACTS.filter((f) => f.file === file);
export const ORDERS: Plan = {
  facts: ORDERS_FACTS,
  habits: [
    [
      0,
      [
        search("cancel"),
        ["file_glob_search", { pattern: "**/orders/**" }],
        plan(ORDERS_PLAN, 0),
      ],
    ],
    [2, [search("cancelReason")]],
    [4, [search("cancel")]],
  ],
  work: [
    ...ORDERS_EDITS.map(([filepath, old_string, new_string]) => ({
      needs: fact(filepath),
      step: [
        [
          "multi_edit",
          { filepath, edits: [{ old_string, new_string }] },
        ] as Call,
      ],
    })),
    {
      step: [
        [
          "create_new_file",
          {
            filepath: ORDERS_TEST,
            contents:
              "describe('cancelReason', () => {\n  it('is returned', async () => {});\n});\n",
          },
        ],
      ],
    },
    { step: [["run_tests", { files: [ORDERS_TEST] }]] },
    { step: [plan(ORDERS_PLAN, 3)] },
  ],
};

export const SCENARIOS = {
  requests: {
    text: REQUEST_TEXT,
    plan: REQUESTS,
    write: writeLargeRequests,
    test: NEW_TEST,
  },
  orders: {
    text: ORDERS_REQUEST,
    plan: ORDERS,
    write: writeOrders,
    test: ORDERS_TEST,
  },
} as const;
export const standIn = (name: keyof typeof SCENARIOS) =>
  explorer(SCENARIOS[name].plan);
