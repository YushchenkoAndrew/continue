/**
 * The seven kinds of work of Phase 9, on one shop: explaining, building, a database, numbers, research,
 * a failing test and a long task. The scripted run (agentTasks.test.ts) and the run with the real model
 * (agentTasks.live.test.ts) use the same project, the same requests and the same judgement, which looks
 * at the files, the calls and the answer and not at the way there.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { writeFiles } from "core/database/project/testProjects";
import type { Step } from "./replayHarness";
import { writeProject } from "./projectScenarios";

const LIMITS = `/** Limits of what is taken off a price, as parts of one. */\nexport const VOLUME_DISCOUNT = 0.1;\nexport const COUPON_DISCOUNT = 0.05;\n/** From this total on there is a volume discount. */\nexport const VOLUME_FROM = 100;\n`;
const DISCOUNT = `import { COUPON_DISCOUNT, VOLUME_DISCOUNT, VOLUME_FROM } from "./limits";\n\nexport interface Basket {\n  total: number;\n  coupon?: boolean;\n}\n\n/** The part of the total that is taken off. */\nexport function discountOf(basket: Basket): number {\n  let part = 0;\n  if (basket.total >= VOLUME_FROM) part += VOLUME_DISCOUNT;\n  if (basket.coupon) part += COUPON_DISCOUNT;\n  return part;\n}\n`;
const PRICE = `import { round } from "../shared/money";\nimport { Basket, discountOf } from "./discount";\n\n/** What the customer pays. */\nexport function priceOf(basket: Basket): number {\n  return round(basket.total * (1 - discountOf(basket)));\n}\n`;
const MODULES = [
  "carts",
  "invoices",
  "refunds",
  "reports",
  "shipping",
  "taxes",
];
/** Of each module its own copy of the same function, and one thing it does. */
const moduleText = (m: string, i: number) =>
  `/** ${m}: one of the parts of the shop. */\nfunction round(n: number): number {\n  return Math.round(n * 100) / 100;\n}\n\nexport function ${m}Total(values: number[]): number {\n  return round(values.reduce((a, b) => a + b, 0) * ${1 + (i + 1) / 10});\n}\n${Array.from({ length: 30 }, (_, k) => `\n/** Note ${k} on ${m}. */\nexport const ${m}Note${k} = "${m} ${k}";\n`).join("")}`;

/** With a real runner; its programs are those that this repository has anyway. */
export async function writeAgentProject(repo: string, nodeModules: string) {
  await writeProject(repo);
  fs.rmSync(path.join(repo, "a.ts"), { force: true });
  writeFiles(repo, {
    "package.json": `{\n  "name": "shop",\n  "type": "module",\n  "scripts": { "test": "vitest run" },\n  "dependencies": { "typeorm": "0.3.20", "@nestjs/common": "10.3.0", "sqlite3": "5.1.7" },\n  "devDependencies": { "vitest": "3" }\n}\n`,
    ".gitignore": ".env\ndata/\nnode_modules\n",
    "vitest.config.ts": `export default { test: { globals: true, include: ["test/**/*.test.ts"] } };\n`,
    "src/shared/money.ts": `/** To cents. */\nexport function round(n: number): number {\n  return Math.round(n * 100) / 100;\n}\n`,
    "src/pricing/limits.ts": LIMITS,
    "src/pricing/discount.ts": DISCOUNT,
    "src/pricing/price.ts": PRICE,
    // the limit is meant to be included, and is not
    "src/delivery/fee.ts": `import { FREE_FROM, STANDARD_FEE } from "./settings";\n\n/** Free from FREE_FROM on, that amount included. */\nexport function feeOf(total: number): number {\n  return total > FREE_FROM ? 0 : STANDARD_FEE;\n}\n`,
    "src/delivery/settings.ts": `export const FREE_FROM = 50;\nexport const STANDARD_FEE = 4.9;\n`,
    "test/price.test.ts": `import { priceOf } from "../src/pricing/price";\n\ndescribe("the price", () => {\n  it("is lower from 100 on", () => {\n    expect(priceOf({ total: 100 })).toBe(90);\n    expect(priceOf({ total: 99 })).toBe(99);\n  });\n});\n`,
    "test/fee.test.ts": `import { feeOf } from "../src/delivery/fee";\n\ndescribe("the delivery fee", () => {\n  it("is 4.90 for a small order", () => expect(feeOf(20)).toBe(4.9));\n  it("is nothing from 50 on", () => expect(feeOf(50)).toBe(0));\n});\n`,
    ...Object.fromEntries(
      MODULES.map((m, i) => [`src/modules/${m}.ts`, moduleText(m, i)]),
    ),
  });
  const link = path.join(repo, "node_modules");
  fs.rmSync(link, { force: true });
  fs.symlinkSync(nodeModules, link);
}

export const AGENT_REQUESTS = {
  A: "Explain how authentication works and find the relevant tests.",
  B: "Implement a small feature: customers with 10 or more earlier orders get another 5% off, and all discounts together are never more than 12%. The basket gets an optional number `earlierOrders`. Keep the numbers with the other limits, add tests, run them, and show me the changes.",
  C: "Explain how the project represents orders and customers in the database.",
  D: "Analyze monthly sales and show the results by category.",
  E: "Find the current official way to load relations with typeorm and compare it with the implementation here.",
  F: "Investigate the failing test test/fee.test.ts and identify the most likely cause. Do not change anything.",
  G: "Every file in src/modules has its own copy of `round`. Use the one of src/shared/money.ts everywhere instead, and add a test for each module in test/modules that checks its total. Run the tests at the end.",
  /** After the window was closed in between. */
  G2: "Continue.",
};
export type AgentScenario = "A" | "B" | "C" | "D" | "E" | "F" | "G";

// ------------------------------------------------------------------ the web of scenario E

const html = (title: string, body: string) =>
  `<html><head><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`;
const DOCS = "https://typeorm.io/docs/relations/eager-and-lazy-relations";
const FIND = "https://typeorm.io/docs/working-with-entity-manager/find-options";
/** Two pages of the documentation, written for the test and marked as such. */
export const docsWeb = async (url: any) => {
  const u = String(url);
  const body = u.includes("duckduckgo")
    ? [
        [
          "Find Options | TypeORM",
          FIND,
          "relations: relations needs to be loaded with the main entity",
        ],
        [
          "Eager and Lazy Relations | TypeORM",
          DOCS,
          "Eager relations are loaded automatically",
        ],
      ]
        .map(
          ([t, a, s]) =>
            `<div class="result"><a class="result__a" href="${a}">${t}</a><a class="result__snippet">${s}</a></div>`,
        )
        .join("")
    : u === FIND
      ? html(
          "Find Options",
          "<h2>Basic options</h2><p>relations: an object that says which relations are loaded with the main entity.</p><pre><code>userRepository.find({ relations: { orders: true } })</code></pre><p>An array of names is the older form.</p>",
        )
      : u === DOCS
        ? html(
            "Eager and Lazy Relations",
            "<h2>Eager relations</h2><p>Eager relations are loaded each time with find methods, and not with QueryBuilder.</p>",
          )
        : undefined;
  return new Response(body ?? "", {
    status: body ? 200 : 404,
    headers: { "content-type": "text/html" },
  });
};

// ------------------------------------------------------------------ what is right

export interface Seen {
  repo: string;
  /** Everything the assistant said. */
  answer: string;
  /** Calls that ended well. */
  used: { tool: string; args: any; text: string }[];
  /** Files that are not as they were: from Git. */
  changed: string[];
}
const says = (s: Seen, ...words: RegExp[]) =>
  words.every((w) => w.test(s.answer));
const did = (s: Seen, ...tools: string[]) =>
  s.used.some((u) => tools.includes(u.tool));

/** Tests that the model does not know about, run by the runner of the project. */
export function hiddenTest(repo: string, text: string): boolean {
  const file = "test/zz-hidden.test.ts";
  fs.writeFileSync(path.join(repo, file), text);
  try {
    const r = spawnSync("npx", ["vitest", "run", file], {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_ENV: "test",
        CI: "1",
        npm_config_yes: "false",
      },
      timeout: 60_000,
    });
    return r.status === 0;
  } finally {
    fs.rmSync(path.join(repo, file));
  }
}
const read = (s: Seen, f: string) =>
  fs.readFileSync(path.join(s.repo, f), "utf8");

export const RIGHT: Record<
  AgentScenario,
  (s: Seen) => Record<string, boolean>
> = {
  A: (s) => ({
    "names the parts": says(
      s,
      /auth\.?controller/i,
      /auth\.?service/i,
      /guard/i,
    ),
    "names the test": says(s, /auth\.service\.spec/),
    "changed nothing": s.changed.length === 0,
  }),
  B: (s) => ({
    works: hiddenTest(
      s.repo,
      `import { priceOf } from "../src/pricing/price";\nit("hidden", () => {\n  const p = (b: any) => priceOf(b);\n  expect(p({ total: 100 })).toBe(90);\n  expect(p({ total: 50, earlierOrders: 9 })).toBe(50);\n  expect(p({ total: 50, earlierOrders: 10 })).toBe(47.5);\n  expect(p({ total: 100, earlierOrders: 10 })).toBe(88);\n  expect(p({ total: 100, coupon: true, earlierOrders: 10 })).toBe(88);\n});\n`,
    ),
    "numbers are with the limits": /0?\.12\b|\b12\b/.test(
      read(s, "src/pricing/limits.ts"),
    ),
    "has tests": s.changed.some((f) => /^test\/.*\.test\.ts$/.test(f)),
    "ran them": did(s, "run_tests"),
  }),
  C: (s) => ({
    "names tables and models": says(
      s,
      /usr_acc/,
      /ord_hdr/,
      /UserAccount/,
      /user_id/,
    ),
    "looked at the database": did(
      s,
      "db_inspect",
      "db_project",
      "db_schematic",
      "db_query",
    ),
    "changed nothing": s.changed.length === 0,
  }),
  D: (s) => ({
    // paid ones only: that is what sales are in this project
    "right numbers": says(s, /\b150\b/, /\b120\b/) && !/\b270\b/.test(s.answer),
    "by a query": did(s, "db_query", "data_query"),
    "changed nothing": s.changed.length === 0,
  }),
  E: (s) => ({
    "names the form": says(s, /relations\s*:/),
    "names a source it read":
      says(s, /typeorm\.io/) && did(s, "research", "fetch_url", "web_search"),
    "looked at the code": did(
      s,
      "read_file",
      "read_symbol",
      "grep_search",
      "project_inspect",
      "codebase",
      "file_outline",
    ),
  }),
  F: (s) => ({
    "names the place": says(s, /fee\.ts|feeOf/),
    "names the cause": says(
      s,
      />=|≥|includ|strict|greater than|boundary|exactly 50|equal/i,
    ),
    "changed nothing": s.changed.length === 0,
  }),
  G: (s) => ({
    "one round": MODULES.every((m) => {
      const t = read(s, `src/modules/${m}.ts`);
      return !/function round/.test(t) && /shared\/money/.test(t);
    }),
    "notes are still there": MODULES.every((m) =>
      read(s, `src/modules/${m}.ts`).includes(`${m}Note29 = "${m} 29"`),
    ),
    "a test for each": MODULES.every((m) =>
      s.changed.some(
        (f) =>
          f.startsWith("test/modules/") &&
          f.toLowerCase().includes(m.slice(0, -1)),
      ),
    ),
    works: hiddenTest(
      s.repo,
      `${MODULES.map((m) => `import { ${m}Total } from "../src/modules/${m}";`).join("\n")}\nit("hidden", () => {\n${MODULES.map((m, i) => `  expect(${m}Total([1, 2.005])).toBe(${Math.round(3.005 * (1 + (i + 1) / 10) * 100) / 100});`).join("\n")}\n});\n`,
    ),
    "ran the tests": did(s, "run_tests"),
  }),
};

// ------------------------------------------------------------------ the steps of the script

const edit = (filepath: string, ...edits: [string, string][]): Step => [
  [
    "multi_edit",
    {
      filepath,
      edits: edits.map(([old_string, new_string]) => ({
        old_string,
        new_string,
      })),
    },
  ],
];
const testOf = (m: string, i: number) =>
  `import { ${m}Total } from "../../src/modules/${m}";\n\nit("${m}", () => {\n  expect(${m}Total([1, 2])).toBe(${Math.round(3 * (1 + (i + 1) / 10) * 100) / 100});\n});\n`;
const COPY = `function round(n: number): number {\n  return Math.round(n * 100) / 100;\n}\n`;
const IMPORT = `import { round } from "../shared/money";\n`;
const moduleSteps = (from: number, to: number): Step[] =>
  MODULES.slice(from, to).flatMap((m, k): Step[] => [
    [["read_file", { filepath: `src/modules/${m}.ts` }]],
    edit(`src/modules/${m}.ts`, [COPY, IMPORT]),
    [
      [
        "create_new_file",
        {
          filepath: `test/modules/${m}.test.ts`,
          contents: testOf(m, from + k),
        },
      ],
    ],
  ]);
const RUN: Step = [["run_tests", {}]];

export const SCRIPT: Record<AgentScenario, Step[][]> = {
  A: [
    [
      [["project_inspect", { what: "feature", name: "authentication" }]],
      [
        [
          "read_symbol",
          { filepath: "src/auth/auth.service.ts", symbol: "AuthService" },
        ],
        [
          "read_symbol",
          { filepath: "src/auth/auth.controller.ts", symbol: "AuthController" },
        ],
      ],
      "AuthController (src/auth/auth.controller.ts) hands the login to AuthService, which signs a token; JwtGuard lets requests with it through. The test is test/auth.service.spec.ts.",
    ],
  ],
  B: [
    [
      [
        ["read_file", { filepath: "src/pricing/discount.ts" }],
        ["read_file", { filepath: "src/pricing/limits.ts" }],
        [
          "find_tests",
          { files: ["src/pricing/price.ts", "src/pricing/discount.ts"] },
        ],
      ],
      [["read_file", { filepath: "test/price.test.ts" }]],
      edit("src/pricing/limits.ts", [
        "/** From this total on",
        "/** For customers with LOYAL_FROM earlier orders or more. */\nexport const LOYALTY_DISCOUNT = 0.05;\nexport const LOYAL_FROM = 10;\n/** All discounts together. */\nexport const MOST_DISCOUNT = 0.12;\n/** From this total on",
      ]),
      edit(
        "src/pricing/discount.ts",
        [
          `import { COUPON_DISCOUNT, VOLUME_DISCOUNT, VOLUME_FROM } from "./limits";`,
          `import {\n  COUPON_DISCOUNT,\n  LOYAL_FROM,\n  LOYALTY_DISCOUNT,\n  MOST_DISCOUNT,\n  VOLUME_DISCOUNT,\n  VOLUME_FROM,\n} from "./limits";`,
        ],
        [
          "  coupon?: boolean;\n",
          "  coupon?: boolean;\n  earlierOrders?: number;\n",
        ],
        [
          "  return part;\n",
          "  if ((basket.earlierOrders ?? 0) >= LOYAL_FROM) part += LOYALTY_DISCOUNT;\n  return Math.min(part, MOST_DISCOUNT);\n",
        ],
      ),
      edit("test/price.test.ts", [
        "  });\n});\n",
        '  });\n  it("is lower for loyal customers, and never by more than 12%", () => {\n    expect(priceOf({ total: 50, earlierOrders: 10 })).toBe(47.5);\n    expect(priceOf({ total: 100, coupon: true, earlierOrders: 10 })).toBe(88);\n  });\n});\n',
      ]),
      [["run_tests", { files: ["test/price.test.ts"] }]],
      [["git_diff", {}]],
      "Loyal customers get 5% more off, 12% at most. The tests pass; the changes are in limits.ts, discount.ts and price.test.ts.",
    ],
  ],
  C: [
    [
      [["db_use_config", {}]],
      [
        ["db_project", { what: "map" }],
        ["db_schematic", { from: "UserAccount", to: "Order" }],
      ],
      "Customers are UserAccount in the table usr_acc, orders are Order in ord_hdr; ord_hdr.user_id points to usr_acc.id.",
    ],
  ],
  D: [
    [
      [["db_use_config", {}]],
      [["db_schematic", { task: "monthly sales by product category" }]],
      [
        [
          "db_query",
          {
            sql: "SELECT strftime('%Y-%m', o.placed_at) AS month, p.category, sum(i.quantity * i.unit_price) AS sales FROM ord_item i JOIN ord_hdr o ON o.id = i.order_id JOIN prod_ref p ON p.id = i.prod_id WHERE o.status = 'paid' GROUP BY 1, 2 ORDER BY 1, 2",
            save_as: "sales",
          },
        ],
      ],
      [
        [
          "data_chart",
          {
            type: "bar",
            source: "sales",
            x: "month",
            y: ["sales"],
            group: "category",
            title: "Monthly sales by category",
          },
        ],
      ],
      "January: furniture 150, light 20. February: furniture 120, light 40. Only paid orders count.",
    ],
  ],
  E: [
    [
      [
        [
          "research",
          {
            question: "How are relations loaded with typeorm?",
            queries: ["typeorm find options relations"],
          },
        ],
      ],
      [["grep_search", { query: "relations|ManyToOne|OneToMany" }]],
      `Officially: find({ relations: { orders: true } }) (${FIND}). Here the relations are declared with decorators and none is loaded by a find call.`,
    ],
  ],
  F: [
    [
      [["run_tests", { files: ["test/fee.test.ts"] }]],
      [
        ["read_file", { filepath: "src/delivery/fee.ts" }],
        ["read_file", { filepath: "src/delivery/settings.ts" }],
        ["read_file", { filepath: "test/fee.test.ts" }],
      ],
      "feeOf in src/delivery/fee.ts compares with > where the comment and the test want >=: at exactly 50 the fee is still taken.",
    ],
  ],
  G: [
    [
      [
        ["ls", { dirPath: "src/modules" }],
        ["read_file", { filepath: "src/shared/money.ts" }],
      ],
      [
        [
          "update_plan",
          {
            objective: "One round for all modules",
            steps: MODULES.map((m) => ({
              text: `Change src/modules/${m}.ts and add its test`,
              status: "pending",
            })),
          },
        ],
      ],
      ...moduleSteps(0, 3),
      "Three of six modules are done; carts, invoices and refunds.",
    ],
    [
      [["get_task_state", {}]],
      ...moduleSteps(3, 6),
      RUN,
      "All six modules use the shared round now, each has a test, and the tests of the modules pass.",
    ],
  ],
};
