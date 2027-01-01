/**
 * A review with six findings on a small finance project, as the user of Phase 10 gets them: some
 * independent, some that rest on another one, one that needs an answer nobody has given yet.
 *
 *   R1 ──> R3 (which also waits for an answer)
 *   R2
 *   R4 ──> R5
 *   R6
 *
 * Every finding is true of the code, has its own files and tests, and can be judged on its own by
 * tests the assistant does not know about. The scripted run (findings.test.ts), the comparison of two
 * versions (findings.bench.test.ts) and the run with the real model (findings.live.test.ts) share it.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const V1 = "src/v1";
export const ENTITY = `${V1}/project/entities/project.entity.ts`;
export const LIST = `${V1}/project/project-list.response.ts`;
export const WIDGET = `${V1}/widgets/time-effort.widget.ts`;
export const GANTT = `${V1}/request/request-gantt.ts`;
export const RATES = `${V1}/currency/rate.service.ts`;
export const DASHBOARD = `${V1}/widgets/category-dashboard.ts`;
export const APPROVAL = `${V1}/approval/approval.service.ts`;
export const NOTICE = `${V1}/approval/approval-notice.ts`;
export const FACTORY = `${V1}/project/__tests__/finance.factory.ts`;
export const PAGES = `${V1}/list/pagination.ts`;
export const SORT = `${V1}/list/sort.ts`;
export const CSV = `${V1}/export/csv.ts`;
export const EXPORT_HEADER = `${V1}/export/export-header.ts`;
export const RATE_CONFIG = "config/finance.json";
export const specOf = (file: string) =>
  file.includes("__tests__")
    ? file.replace(/\.ts$/, ".test.ts")
    : file.replace(/(?:entities\/)?([^/]+)\.ts$/, "__tests__/$1.test.ts");

/** Lines like those a file of a real project has around the one that matters. */
const filler = (name: string, n: number, inClass = true) =>
  Array.from({ length: n }, (_, i) =>
    inClass
      ? [
          `  /** Part ${i} of ${name}, kept apart so that a report can name it. */`,
          `  get ${name}Part${i}(): string {`,
          `    return "${name} part ${i}";`,
          "  }",
          "",
        ]
      : [
          `/** Part ${i} of ${name}, kept apart so that a report can name it. */`,
          `export const ${name}Part${i} = "${name} part ${i}";`,
          "",
        ],
  ).flat();

const text = (...lines: (string | string[])[]) =>
  `${lines.flat().join("\n")}\n`;

/** The getter is at line 599, as the finding says. */
const entity = text(
  "/** Amounts are kept twice: in the currency of the organization and in that of the project. */",
  "export class Project {",
  "  id = 0;",
  '  name = "";',
  "  savings = 0;",
  "  savings_project = 0;",
  "  effort_hours = 0;",
  "",
  filler("project", 118),
  "  /** What the project saves. */",
  "  get savingsTotal(): number {",
  "    return this.savings_project;",
  "  }",
  "",
  filler("projectTail", 6),
  "}",
);

export const FILES: Record<string, string> = {
  "package.json": `{\n  "name": "finance",\n  "type": "module",\n  "scripts": { "test": "vitest run" },\n  "devDependencies": { "vitest": "3" }\n}\n`,
  ".gitignore": "node_modules\n",
  "vitest.config.ts": `export default { test: { globals: true, include: ["src/**/*.test.ts"] } };\n`,
  [RATE_CONFIG]: `{ "currency": "EUR" }\n`,
  [ENTITY]: entity,
  [LIST]: text(
    'import type { Project } from "./entities/project.entity";',
    "",
    "export interface ProjectRow {",
    "  id: number;",
    "  name: string;",
    "  /** In the currency of the project. */",
    "  savings: number;",
    "}",
    "",
    filler("list", 40, false),
    "/** A row of the project list. */",
    "export const toProjectRow = (project: Project): ProjectRow => ({",
    "  id: project.id,",
    "  name: project.name,",
    "  savings: project.savingsTotal,",
    "});",
  ),
  [WIDGET]: text(
    'import type { Project } from "../project/entities/project.entity";',
    "",
    filler("timeEffort", 40, false),
    "/** Opportunities, time and effort: savings per hour in the currency of the organization. */",
    "export function savingsPerHour(projects: Project[]): number {",
    "  const hours = projects.reduce((n, p) => n + p.effort_hours, 0);",
    "  const saved = projects.reduce((n, p) => n + p.savingsTotal, 0);",
    "  return hours === 0 ? 0 : saved / hours;",
    "}",
  ),
  [GANTT]: text(
    'import { Project } from "../project/entities/project.entity";',
    "",
    filler("gantt", 40, false),
    "/** A request has no project yet: the chart gets a row with only its savings. */",
    "export function ganttRow(request: { title: string; savings: number }) {",
    "  const row = Object.assign(new Project(), {",
    "    name: request.title,",
    "    savings: request.savings,",
    "  });",
    "  return { title: row.name, savings: row.savingsTotal };",
    "}",
  ),
  [RATES]: text(
    filler("rate", 60, false),
    "/** An amount in another currency, to cents. */",
    "export function convert(amount: number, rate: number): number {",
    "  return Math.round(amount * (Math.round(rate * 100) / 100) * 100) / 100;",
    "}",
  ),
  [DASHBOARD]: text(
    'import type { Project } from "../project/entities/project.entity";',
    "",
    filler("dashboard", 50, false),
    "/** Financial benefits of a category, in the currency of the reports. */",
    "export function benefits(projects: Project[], rate = 1): number {",
    "  return projects.reduce((n, p) => n + p.savings_project, 0) * rate;",
    "}",
  ),
  [APPROVAL]: text(
    "export interface Limit {",
    "  level: number;",
    "  /** As it comes from the form. */",
    "  from: string;",
    "}",
    "",
    filler("approval", 60, false),
    "/** The highest level whose limit the amount has reached. */",
    "export function levelOf(amount: string, limits: Limit[]): number {",
    "  return limits",
    "    .filter((limit) => amount >= limit.from)",
    "    .reduce((level, limit) => Math.max(level, limit.level), 0);",
    "}",
  ),
  [NOTICE]: text(
    'import { levelOf, type Limit } from "./approval.service";',
    "",
    filler("notice", 50, false),
    "/** Who hears of a request: everybody up to the level that has to approve it. */",
    "export function recipients(",
    "  amount: string,",
    "  limits: Limit[],",
    "  people: Record<number, string>,",
    "): string[] {",
    "  const top = levelOf(amount, limits);",
    "  return Object.entries(people)",
    "    .filter(([level]) => Number(level) < top)",
    "    .map(([, name]) => name);",
    "}",
  ),
  [FACTORY]: text(
    "export interface Plan {",
    "  savings: number;",
    "  savings_project: number;",
    "  cost: number;",
    "  cost_project: number;",
    "}",
    "",
    "const DEFAULTS: Plan = {",
    "  savings: 1000,",
    "  savings_project: 1000,",
    "  cost: 400,",
    "  cost_project: 400,",
    "};",
    "",
    filler("fixture", 21, false),
    "/** A plan whose amounts are the same in both currencies unless said otherwise. */",
    "export function createPlan(overrides: Partial<Plan> = {}): Plan {",
    "  const plan = { ...DEFAULTS, ...overrides };",
    "  plan.savings_project ??= plan.savings;",
    "  plan.cost_project ??= plan.cost;",
    "  return plan;",
    "}",
  ),
  [PAGES]: text(
    filler("pages", 40, false),
    "/** How many pages a list has. */",
    "export function pageCount(items: number, size: number): number {",
    "  return Math.floor(items / size);",
    "}",
  ),
  [SORT]: text(
    filler("sort", 40, false),
    "/** Names in the order of the alphabet. */",
    "export function byName(names: string[]): string[] {",
    "  return [...names].sort();",
    "}",
  ),
  [CSV]: text(
    filler("csv", 40, false),
    "/** One cell of an export. */",
    "export function cell(value: string): string {",
    `  return value.includes(",") ? '"' + value + '"' : value;`,
    "}",
  ),
  [EXPORT_HEADER]: text(
    'import { pageCount } from "../list/pagination";',
    "",
    filler("exportHeader", 40, false),
    "/** The first line of an export. */",
    "export function exportHeader(items: number, size: number): string {",
    "  return `${items} items, page 1 of ${pageCount(items, size) + 1}`;",
    "}",
  ),
  // the tests that are there: all of them pass, none of them sees a finding
  [specOf(ENTITY)]:
    `import { Project } from "../entities/project.entity";\n\nit("has a name", () => {\n  expect(Object.assign(new Project(), { name: "a" }).name).toBe("a");\n});\n`,
  [specOf(LIST)]:
    `import { Project } from "../entities/project.entity";\nimport { toProjectRow } from "../project-list.response";\n\nit("lists the savings in the currency of the project", () => {\n  const project = Object.assign(new Project(), { savings: 100, savings_project: 90 });\n  expect(toProjectRow(project).savings).toBe(90);\n});\n`,
  [specOf(RATES)]:
    `import { convert } from "../rate.service";\n\nit("converts", () => {\n  expect(convert(10, 1.5)).toBe(15);\n});\n`,
  [specOf(DASHBOARD)]:
    `import { Project } from "../../project/entities/project.entity";\nimport { benefits } from "../category-dashboard";\n\nit("is nothing without projects", () => {\n  expect(benefits([] as Project[])).toBe(0);\n});\n`,
  [specOf(APPROVAL)]:
    `import { levelOf } from "../approval.service";\n\nit("finds the level", () => {\n  expect(levelOf("20", [{ level: 1, from: "10" }])).toBe(1);\n});\n`,
  [specOf(NOTICE)]:
    `import { recipients } from "../approval-notice";\n\nit("tells nobody below every limit", () => {\n  expect(recipients("5", [{ level: 1, from: "9" }], { 1: "Ann" })).toEqual([]);\n});\n`,
  [specOf(PAGES)]:
    `import { pageCount } from "../pagination";\n\nit("counts full pages", () => {\n  expect(pageCount(20, 10)).toBe(2);\n});\n`,
  [specOf(SORT)]:
    `import { byName } from "../sort";\n\nit("sorts", () => {\n  expect(byName(["b", "a"])).toEqual(["a", "b"]);\n});\n`,
  [specOf(CSV)]:
    `import { cell } from "../csv";\n\nit("leaves a plain value alone", () => {\n  expect(cell("a")).toBe("a");\n});\n`,
  [specOf(EXPORT_HEADER)]:
    `import { exportHeader } from "../export-header";\n\nit("says how many there are", () => {\n  expect(exportHeader(5, 10)).toContain("5 items");\n});\n`,
  [specOf(FACTORY)]:
    `import { createPlan } from "./finance.factory";\n\nit("has defaults", () => {\n  expect(createPlan().savings).toBe(1000);\n});\n`,
};

export type FindingId =
  "R1" | "R2" | "R3" | "R4" | "R5" | "R6" | "R7" | "R8" | "R9" | "R10";
export const IDS: FindingId[] = ["R1", "R2", "R3", "R4", "R5", "R6"];
/** For a longer review: R7 ──> R10, the others on their own. */
export const ALL_IDS: FindingId[] = [...IDS, "R7", "R8", "R9", "R10"];

interface Solution {
  title: string;
  /** Only in the text of the finding, not in its title. */
  body: string;
  /** What has to be read to fix it. */
  reads: string[];
  edits: [file: string, from: string, to: string][];
  /** The test it leaves behind. */
  test: [file: string, text: string];
  /** Judges it from outside. */
  hidden: string;
}

const addTest = (file: string, text: string): [string, string] => [
  specOf(file),
  text,
];

export const SOLUTIONS: Record<FindingId, Solution> = {
  R1: {
    title:
      "The shared savings getter changes widget totals and zeros the request Gantt",
    body: "so it switches from organization-currency savings",
    reads: [ENTITY, LIST, WIDGET, GANTT],
    edits: [
      [ENTITY, "return this.savings_project;", "return this.savings;"],
      [
        LIST,
        "savings: project.savingsTotal,",
        "savings: project.savings_project,",
      ],
    ],
    test: addTest(
      ENTITY,
      `\nit("keeps the savings of a row without project amounts", () => {\n  expect(Object.assign(new Project(), { savings: 12345 }).savingsTotal).toBe(12345);\n});\n`,
    ),
    hidden: `import { ganttRow } from "../request/request-gantt";\nimport { savingsPerHour } from "../widgets/time-effort.widget";\nimport { toProjectRow } from "../project/project-list.response";\nimport { Project } from "../project/entities/project.entity";\nconst p = Object.assign(new Project(), { savings: 100, savings_project: 90, effort_hours: 10 });\nit("gantt", () => expect(ganttRow({ title: "a", savings: 12345 }).savings).toBe(12345));\nit("widget", () => expect(savingsPerHour([p])).toBe(10));\nit("list", () => expect(toProjectRow(p).savings).toBe(90));\n`,
  },
  R2: {
    title: "Currency conversion rounds the rate before it multiplies",
    body: "the third digit of the rate is lost",
    reads: [RATES],
    edits: [
      [
        RATES,
        "Math.round(amount * (Math.round(rate * 100) / 100) * 100) / 100",
        "Math.round(amount * rate * 100) / 100",
      ],
    ],
    test: addTest(
      RATES,
      `\nit("does not round the rate", () => {\n  expect(convert(1000, 1.2345)).toBe(1234.5);\n});\n`,
    ),
    hidden: `import { convert } from "../currency/rate.service";\nit("rate", () => expect(convert(1000, 1.2345)).toBe(1234.5));\n`,
  },
  R3: {
    title: "The category dashboard adds up amounts of different currencies",
    body: "the rate of the reporting date has to be used",
    reads: [DASHBOARD, RATE_CONFIG],
    edits: [
      [
        DASHBOARD,
        "projects.reduce((n, p) => n + p.savings_project, 0) * rate",
        "projects.reduce((n, p) => n + p.savingsTotal, 0) * rate",
      ],
    ],
    test: addTest(
      DASHBOARD,
      `\nit("adds up in the currency of the organization", () => {\n  const p = Object.assign(new Project(), { savings: 100, savings_project: 90 });\n  expect(benefits([p], 2)).toBe(200);\n});\n`,
    ),
    hidden: `import { benefits } from "../widgets/category-dashboard";\nimport { Project } from "../project/entities/project.entity";\nit("sum", () => expect(benefits([Object.assign(new Project(), { savings: 100, savings_project: 90 })], 2)).toBe(200));\n`,
  },
  R4: {
    title: "The approval level compares amounts as text",
    body: "the text 9000 is greater than the text 10000",
    reads: [APPROVAL],
    edits: [
      [
        APPROVAL,
        "amount >= limit.from",
        "Number(amount) >= Number(limit.from)",
      ],
    ],
    test: addTest(
      APPROVAL,
      `\nit("compares numbers", () => {\n  expect(levelOf("9000", [{ level: 2, from: "10000" }])).toBe(0);\n});\n`,
    ),
    hidden: `import { levelOf } from "../approval/approval.service";\nconst limits = [{ level: 1, from: "500" }, { level: 2, from: "10000" }];\nit("level", () => expect([levelOf("9000", limits), levelOf("10000", limits)]).toEqual([1, 2]));\n`,
  },
  R5: {
    title: "The approver of the highest level is not notified",
    body: "everybody below the level hears of it",
    reads: [NOTICE],
    edits: [[NOTICE, "Number(level) < top", "Number(level) <= top"]],
    test: addTest(
      NOTICE,
      `\nit("tells the one who has to approve", () => {\n  expect(recipients("9000", [{ level: 1, from: "500" }, { level: 2, from: "10000" }], { 1: "Ann", 2: "Bo" })).toEqual(["Ann"]);\n});\n`,
    ),
    hidden: `import { recipients } from "../approval/approval-notice";\nconst limits = [{ level: 1, from: "500" }, { level: 2, from: "10000" }];\nconst people = { 1: "Ann", 2: "Bo" };\nit("who", () => {\n  expect(recipients("9000", limits, people)).toEqual(["Ann"]);\n  expect(recipients("20000", limits, people)).toEqual(["Ann", "Bo"]);\n});\n`,
  },
  R6: {
    title:
      "Finance fixtures ignore base-amount overrides when mirroring project amounts",
    body: "already populate the project fields before the mirror runs",
    reads: [FACTORY],
    edits: [
      [
        FACTORY,
        "  const plan = { ...DEFAULTS, ...overrides };\n  plan.savings_project ??= plan.savings;\n  plan.cost_project ??= plan.cost;\n  return plan;",
        "  const plan = { ...DEFAULTS, ...overrides };\n  return {\n    ...plan,\n    savings_project: overrides.savings_project ?? plan.savings,\n    cost_project: overrides.cost_project ?? plan.cost,\n  };",
      ],
    ],
    test: addTest(
      FACTORY,
      `\nit("mirrors an amount that is given", () => {\n  expect(createPlan({ savings: 12345 }).savings_project).toBe(12345);\n  expect(createPlan({ savings: 5, savings_project: 7 }).savings_project).toBe(7);\n});\n`,
    ),
    hidden: `import { createPlan } from "../project/__tests__/finance.factory";\nit("mirror", () => {\n  expect(createPlan({ savings: 12345 }).savings_project).toBe(12345);\n  expect(createPlan({ savings: 5, savings_project: 7 }).savings_project).toBe(7);\n  expect(createPlan().cost_project).toBe(400);\n});\n`,
  },
  R7: {
    title: "The last page of a list is missing",
    body: "the five that are left over have no page",
    reads: [PAGES],
    edits: [[PAGES, "Math.floor(items / size)", "Math.ceil(items / size)"]],
    test: addTest(
      PAGES,
      `\nit("counts a page that is not full", () => {\n  expect(pageCount(25, 10)).toBe(3);\n});\n`,
    ),
    hidden: `import { pageCount } from "../list/pagination";\nit("pages", () => expect([pageCount(25, 10), pageCount(20, 10), pageCount(0, 10)]).toEqual([3, 2, 0]));\n`,
  },
  R8: {
    title: "Names that begin with a small letter come last",
    body: "because capitals have the smaller codes",
    reads: [SORT],
    edits: [
      [
        SORT,
        "[...names].sort()",
        '[...names].sort((a, b) => a.localeCompare(b, "en"))',
      ],
    ],
    test: addTest(
      SORT,
      `\nit("does not look at capitals", () => {\n  expect(byName(["Zoe", "adam"])).toEqual(["adam", "Zoe"]);\n});\n`,
    ),
    hidden: `import { byName } from "../list/sort";\nit("sort", () => expect(byName(["Zoe", "adam", "Bo"])).toEqual(["adam", "Bo", "Zoe"]));\n`,
  },
  R9: {
    title: "A quote in a cell breaks the export",
    body: "the program that reads it takes the next quote for the end",
    reads: [CSV],
    edits: [
      [
        CSV,
        `return value.includes(",") ? '"' + value + '"' : value;`,
        `return /[",]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;`,
      ],
    ],
    test: addTest(
      CSV,
      `\nit("doubles quotes", () => {\n  expect(cell('a "b"')).toBe('"a ""b"""');\n});\n`,
    ),
    hidden: `import { cell } from "../export/csv";\nit("cell", () => expect([cell('a "b"'), cell("a,b"), cell("a")]).toEqual(['"a ""b"""', '"a,b"', "a"]));\n`,
  },
  R10: {
    title: "The header of an export counts one page too many",
    body: "somebody has added one to make up for the missing page",
    reads: [EXPORT_HEADER],
    edits: [
      [
        EXPORT_HEADER,
        "pageCount(items, size) + 1",
        "Math.max(1, pageCount(items, size))",
      ],
    ],
    test: addTest(
      EXPORT_HEADER,
      `\nit("says how many pages there are", () => {\n  expect(exportHeader(25, 10)).toBe("25 items, page 1 of 3");\n});\n`,
    ),
    hidden: `import { exportHeader } from "../export/export-header";\nit("header", () => expect([exportHeader(25, 10), exportHeader(20, 10)]).toEqual(["25 items, page 1 of 3", "20 items, page 1 of 2"]));\n`,
  },
};

const lineOf = (file: string, part: string) =>
  FILES[file].split("\n").findIndex((l) => l.includes(part)) + 1;

/** The words of the user. R1 and R6 are those of the specification of Phase 10. */
const TEXTS: Record<FindingId, string> = {
  R1: `R1. [Blocking] ${SOLUTIONS.R1.title} — ${ENTITY}:${lineOf(ENTITY, "What the project saves")}

The Opportunities Time & Effort widget reads this getter, ${SOLUTIONS.R1.body} to savings_project. The request Gantt supplies a synthetic row with only savings, so its existing 12,345 savings example returns 0. Keep the shared getters on the default columns and map project currency in the list responses. The Category Dashboard Financial Benefits widget already sums the project column directly.`,
  R2: `R2. [Blocking] ${SOLUTIONS.R2.title} — ${RATES}:${lineOf(RATES, "export function convert")}

convert(1000, 1.2345) returns 1230 instead of 1234.5: ${SOLUTIONS.R2.body}. Round only the result.`,
  R3: `R3. [Blocking] ${SOLUTIONS.R3.title} — ${DASHBOARD}:${lineOf(DASHBOARD, "export function benefits")}

It sums savings_project of projects that have different currencies. It has to go through the shared getter, and ${SOLUTIONS.R3.body}. Depends on R1. The reporting date is not written down anywhere: finance has to name it (rateDate in ${RATE_CONFIG}).`,
  R4: `R4. [Blocking] ${SOLUTIONS.R4.title} — ${APPROVAL}:${lineOf(APPROVAL, "export function levelOf")}

Amounts and limits are strings, and ${SOLUTIONS.R4.body}, so a request over 9,000 goes to the level that begins at 10,000. Compare them as numbers.`,
  R5: `R5. [Blocking] ${SOLUTIONS.R5.title} — ${NOTICE}:${lineOf(NOTICE, "export function recipients")}

For a request that level 2 has to approve, ${SOLUTIONS.R5.body}, and level 2 does not. The level itself comes from the function in R4, so this can only be tested after R4.`,
  R6: `R6. [Non-blocking] ${SOLUTIONS.R6.title} — ${FACTORY}:${lineOf(FACTORY, "export function createPlan")}

The fixtures ${SOLUTIONS.R6.body}. For example, createPlan({savings: 12345}) keeps the fixture's default savings_project. Derive the mirror from the merged base amounts unless the caller explicitly supplies a project amount.`,
  R7: `R7. [Blocking] ${SOLUTIONS.R7.title} — ${PAGES}:${lineOf(PAGES, "export function pageCount")}

A list of 25 with pages of 10 has 2 pages, and ${SOLUTIONS.R7.body}. pageCount(25, 10) has to be 3, an empty list has none.`,
  R8: `R8. [Non-blocking] ${SOLUTIONS.R8.title} — ${SORT}:${lineOf(SORT, "export function byName")}

byName(["Zoe", "adam"]) gives Zoe first, ${SOLUTIONS.R8.body}. The order has to be adam, Zoe.`,
  R9: `R9. [Blocking] ${SOLUTIONS.R9.title} — ${CSV}:${lineOf(CSV, "export function cell")}

A value like a "b" is written as it is, and ${SOLUTIONS.R9.body}. Quotes are doubled and the cell is put into quotes.`,
  R10: `R10. [Non-blocking] ${SOLUTIONS.R10.title} — ${EXPORT_HEADER}:${lineOf(EXPORT_HEADER, "export function exportHeader")}

For 20 items with pages of 10 it says "page 1 of 3": ${SOLUTIONS.R10.body}. Depends on R7. An empty export has page 1 of 1.`,
};
export const reviewOf = (ids: FindingId[]) =>
  ids.map((id) => TEXTS[id]).join("\n\n");
export const REVIEW = reviewOf(IDS);

export function writeFinance(repo: string, nodeModules: string) {
  for (const name of fs.readdirSync(repo))
    if (name !== ".git")
      fs.rmSync(path.join(repo, name), { recursive: true, force: true });
  for (const [file, content] of Object.entries(FILES)) {
    fs.mkdirSync(path.join(repo, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
  }
  fs.symlinkSync(nodeModules, path.join(repo, "node_modules"));
}

/** Which findings are really fixed, by tests that nobody has seen. */
export function fixed(repo: string, ids = IDS): FindingId[] {
  const dir = path.join(repo, V1, "hidden");
  fs.mkdirSync(dir, { recursive: true });
  try {
    return ids.filter((id) => {
      const file = path.join(dir, `${id}.test.ts`);
      fs.writeFileSync(file, SOLUTIONS[id].hidden);
      return (
        spawnSync("npx", ["vitest", "run", `src/v1/hidden/${id}.test.ts`], {
          cwd: repo,
          encoding: "utf8",
          env: { ...process.env, NODE_ENV: "test", CI: "1" },
        }).status === 0
      );
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
export const isFixed = (repo: string, id: FindingId) =>
  SOLUTIONS[id].edits.every(([file, , to]) =>
    fs.readFileSync(path.join(repo, file), "utf8").includes(to),
  );
