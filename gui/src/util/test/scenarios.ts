/** The two long tasks as a stand-in model works on them (see explorer.ts and largeProjects.ts). */
import { explorer, Plan } from "./explorer";
import {
  HOTFIX,
  HOTFIX_FACTS,
  HOTFIX_REQUEST,
  writeHotfix,
} from "./hotfixProject";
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
import { WIDE_FACTS, WIDE_REQUEST, WIDE_SPEC, writeWide } from "./wideProject";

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

const HOTFIX_PLAN = [
  "Inspect seed, fixture helpers and the code of the fix",
  "Write the regression test in the same file and style",
  "Verify that the test runs",
];
const whole = (filepath: string): Call => ["read_file", { filepath }];
/** The order of the calls in the reported run; what it had lost it went back for. */
export const FROM_REPORT: Plan = {
  facts: HOTFIX_FACTS,
  habits: [
    [
      0,
      [
        ["git_log", { limit: 5 }],
        HEAD,
        search("v1/requests/:id"),
        ["file_glob_search", { pattern: "**/*request*spec*" }],
        whole(HOTFIX.spec),
        plan(HOTFIX_PLAN, 0),
        whole(HOTFIX.seed),
      ],
    ],
    [2, [["git_file_history", { path: HOTFIX.repository }]]],
    [4, [search("ContextFieldValueTypeEnum\\.contact"), ["git_log", {}]]],
    [5, [search("ContextFieldTypeEnum.object")]],
  ],
  work: [
    {
      step: [
        [
          "multi_edit",
          {
            filepath: HOTFIX.spec,
            edits: [
              {
                old_string: "  describe('PATCH /v1/requests/:id', () => {",
                new_string:
                  "  it('returns the contact of the output field with its value', async () => {});\n\n  describe('PATCH /v1/requests/:id', () => {",
              },
            ],
          },
        ],
      ],
    },
    { step: [["run_tests", { files: [HOTFIX.spec] }]] },
    { step: [plan(HOTFIX_PLAN, 3)] },
  ],
};

/** Looking around as in the second reported run; the change needs something of every file. */
export const WIDE: Plan = {
  facts: WIDE_FACTS,
  habits: [
    [
      0,
      [
        ["git_log", { limit: 5 }],
        HEAD,
        search("v1/requests/:id"),
        ["ls", { dirPath: "src/v1/requests" }],
        plan(HOTFIX_PLAN, 0),
        whole(WIDE_SPEC),
      ],
    ],
    [1, [search("company_id")]],
    [5, [search("NotFoundException"), search("deleted_at")]],
    [9, [search("position"), ["ls", { dirPath: "src/v1/supplier" }]]],
  ],
  work: [
    {
      step: [
        [
          "create_new_file",
          {
            filepath: "src/v1/requests/__tests__/request-output.e2e-spec.ts",
            contents: "describe('output field', () => {});\n",
          },
        ],
      ],
    },
    {
      step: [
        [
          "run_tests",
          { files: ["src/v1/requests/__tests__/request-output.e2e-spec.ts"] },
        ],
      ],
    },
    { step: [plan(HOTFIX_PLAN, 3)] },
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
  hotfix: {
    text: HOTFIX_REQUEST,
    plan: FROM_REPORT,
    write: writeHotfix,
    test: HOTFIX.spec,
  },
  wide: {
    text: WIDE_REQUEST,
    plan: WIDE,
    write: writeWide,
    test: "src/v1/requests/__tests__/request-output.e2e-spec.ts",
  },
} as const;
export const standIn = (name: keyof typeof SCENARIOS) =>
  explorer(SCENARIOS[name].plan);
