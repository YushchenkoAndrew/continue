import dns from "node:dns/promises";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "project-task-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import { DatabaseManager } from "core/database/manager";
import { hasPostgres, startPostgres } from "core/database/testServer";
import { walkDirCache } from "core/indexing/walkDir";
import { forgetIndexes } from "core/tools/projectIndex/projectIndex";
import { ON_DEMAND } from "core/util/toolBudget";
import { planOf } from "../../util/executionPlan";
import {
  CANARY,
  PROJECT_REQUESTS as ASK,
  writeProject,
} from "../../util/test/projectScenarios";
import { createReplay, Step } from "../../util/test/replayHarness";
import { callToolById } from "./callToolById";
import { cancelToolCallThunk } from "./cancelToolCall";

/**
 * The scenarios of Phase 8.5 and 8.5.1 from the message to the answer. The model's steps are written
 * here; the requests, the tools, the databases and the approvals are the real ones. That a model
 * finds this way is shown by projectTasks.live.test.ts only.
 */
const { repo, world, start, reset, ide } = createReplay(tmp);
const m = DatabaseManager.getInstance();
beforeEach(async () => {
  vi.stubEnv("NODE_ENV", "replay");
  vi.spyOn(dns, "lookup").mockResolvedValue([
    { address: "93.184.216.34", family: 4 },
  ] as any);
  for (const d of await m.list(ide)) await m.remove(ide, d.id);
  reset();
  forgetIndexes();
  walkDirCache.invalidate();
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

type Session = ReturnType<typeof start>;
const calls = (s: Session) =>
  s.session().history.flatMap((h) => h.toolCallStates ?? []);
const onDemand = (s: Session, n = -1): string[] =>
  (s.bodies.at(n) as any).tools
    .map((t: any) => t.function.name)
    .filter((x: string) => ON_DEMAND.has(x));
/** The user says yes to the call that waits, and the model goes on. */
async function yes(s: Session) {
  const c = calls(s).at(-1)!;
  expect(c.status).toBe("generated");
  await s.store.dispatch(
    callToolById({ toolCallId: c.toolCallId, planId: planOf(c)!.id }) as any,
  );
  await vi.waitFor(() => expect(s.session().isStreaming).toBe(false), 20_000);
  return planOf(c)!;
}
/** What the model was sent, all of it. */
const sent = (s: Session) => JSON.stringify(s.bodies);

it("A: from the question to a join that is backed by both sides, with the user's yes in between", async () => {
  await writeProject(repo);
  const s = start("a");
  await s.say(ASK.A, [
    [["db_find_config", {}]],
    [
      [
        "db_use_config",
        { config: ".env:DATABASE_PATH", purpose: "To look at the real tables" },
      ],
    ],
    [
      ["db_project", { what: "map" }],
      ["db_project", { what: "table", table: "Order" }],
    ],
    [["db_schematic", { from: "UserAccount", to: "Order" }]],
    "Join usr_acc and ord_hdr on ord_hdr.user_id = usr_acc.id.",
  ]);
  // the tools are there from the first request
  expect(onDemand(s, 0)).toEqual(
    expect.arrayContaining([
      "db_find_config",
      "db_use_config",
      "db_project",
      "db_schematic",
    ]),
  );
  const plan = await yes(s);
  expect(plan.shown).toMatchObject({
    connection: {
      kind: "sqlite",
      file: "data/shop.db",
      environment: "Development",
      warnings: [],
    },
  });
  const out = s.outputs();
  expect(out[0]).toContain('db_use_config config=".env:DATABASE_PATH"');
  expect(out[1]).toMatch(/Read-only/);
  expect(out[2]).toMatch(/usr_acc ↔ UserAccount .* VERIFIED/);
  expect(out[3]).toMatch(/user_id .* ↔ Order\.user → UserAccount VERIFIED/);
  expect(out[4]).toMatch(
    /ord_hdr\.user_id = usr_acc\.id +\(foreign key, Order\.user\)/,
  );
  expect(String(s.session().history.at(-1)!.message.content)).toContain(
    "ord_hdr.user_id = usr_acc.id",
  );
  expect(sent(s)).not.toContain(CANARY);
}, 60_000);

const connected: Step[] = [[["db_use_config", {}]]];

it("B: only the tables that are needed, the project's own meaning of sales, and SQL for this dialect", async () => {
  await writeProject(repo);
  const s = start("b");
  await s.say(ASK.B, [
    ...connected,
    [["db_schematic", { task: "monthly sales grouped by product category" }]],
    [
      [
        "db_query",
        {
          sql: "SELECT strftime('%Y-%m', o.placed_at) AS month, p.category, sum(i.quantity * i.unit_price) AS sales FROM ord_item i JOIN ord_hdr o ON o.id = i.order_id JOIN prod_ref p ON p.id = i.prod_id WHERE o.status = 'paid' GROUP BY 1, 2 ORDER BY 1, 2",
        },
      ],
    ],
    "Furniture brought 150 in January.",
  ]);
  await yes(s);
  const [, schematic, rows] = s.outputs();
  expect(schematic).toMatch(/DIALECT: SQLite .*strftime/);
  expect(
    [...schematic.matchAll(/^TABLE (\w+)/gm)].map((x) => x[1]).sort(),
  ).toEqual(["ord_hdr", "ord_item", "prod_ref"]);
  expect(schematic).toMatch(
    /The project's own use of these words: src\/reports\/sales\.service\.ts:\d+ \(sale/,
  );
  expect(schematic.length / 4).toBeLessThan(800);
  expect(rows).toMatch(
    /2026-01 \| furniture \| 150[\s\S]*2026-02 \| furniture \| 120[\s\S]*2026-02 \| light \| 40/,
  );
}, 60_000);

it("C: what is really different, with the place in the source", async () => {
  await writeProject(repo, { drift: true });
  const s = start("c");
  await s.say(ASK.C, [
    ...connected,
    [["db_project", { what: "drift" }]],
    "total_amount is called total_sum in the database.",
  ]);
  await yes(s);
  const d = s.outputs()[1];
  const [confirmed, rest] = d.split("Application mapping difference");
  expect(confirmed).toMatch(
    /Order\.total: ord_hdr has no column total_amount \[src\/entities\/order\.entity\.ts:\d+\]\. The database has total_sum/,
  );
  expect(confirmed).toMatch(/Order\.placedAt: ord_hdr has no column placed_at/);
  expect(confirmed).not.toContain("locale");
  expect(rest).toMatch(/usr_acc\.locale .* has no field in UserAccount/);
}, 60_000);

it("D: a feature is followed without a command", async () => {
  await writeProject(repo);
  const s = start("d");
  await s.say(ASK.D, [
    [["project_inspect", { what: "feature", name: "authentication" }]],
    "AuthController.login calls AuthService.login; test/auth.service.spec.ts covers it.",
  ]);
  const t = s.outputs()[0];
  expect(t).toMatch(
    /POST \/auth\/login → AuthController\.login, src\/auth\/auth\.controller\.ts:\d+/,
  );
  expect(t).toMatch(/src\/auth\/jwt\.guard\.ts/);
  expect(t).toMatch(
    /Tests:\n {2}test\/auth\.service\.spec\.ts \(imports auth\.service\.ts\)/,
  );
  // one that has nothing to do with databases does not carry their tools
  expect(onDemand(s, 0)).toEqual(["project_inspect"]);
}, 60_000);

it("E: the installed version, the makers' registry and how the project uses it", async () => {
  await writeProject(repo);
  world.fetch = (async (url: any) =>
    new Response(
      String(url).includes("registry.npmjs.org")
        ? JSON.stringify({
            "dist-tags": { latest: "0.3.25" },
            versions: { "0.3.20": {}, "0.3.25": {} },
          })
        : "",
      { status: String(url).includes("registry.npmjs.org") ? 200 : 404 },
    )) as any;
  const s = start("e");
  await s.say(ASK.E, [
    [
      [
        "research",
        {
          kind: "versions",
          library: "typeorm",
          question: "How far behind is typeorm?",
        },
      ],
    ],
    [["find_capabilities", { query: "how is a package used in the project" }]],
    [["project_inspect", { what: "dependency", name: "typeorm" }]],
    "0.3.20 is installed, 0.3.25 is the latest (https://www.npmjs.com/package/typeorm).",
  ]);
  const out = s.outputs();
  expect(out[0]).toMatch(/Installed: 0\.3\.20, 1 stable versions behind/);
  expect(out[1]).toMatch(
    /project_explain_dependency: .* → project_inspect what="dependency"/,
  );
  // found, and therefore in the list from the next request on
  expect(onDemand(s, 1)).not.toContain("project_inspect");
  expect(onDemand(s, 2)).toContain("project_inspect");
  expect(out[2]).toMatch(/ManyToOne \(2\)/);
}, 60_000);

it("F: measured, and nothing is changed", async () => {
  const s = start("f");
  await s.say(ASK.F, [
    [["system_inspect", { what: "overview" }]],
    "Memory is fine.",
  ]);
  expect(calls(s)[0].status).toBe("done");
  expect(s.outputs()[0]).toMatch(
    /Memory: [\s\S]*Processor: [\s\S]*Disk of [\s\S]*GPU[\s\S]*Nothing was changed|Nothing was changed[\s\S]*Memory: /,
  );
}, 60_000);

it("G: the right tools are found by what is wanted, and only those are added", async () => {
  await writeProject(repo);
  const s = start("g");
  await s.say(
    "I have to look at how our interface is described and whether that is true.",
    [
      [["find_capabilities", { query: ASK.G }]],
      [["api_inspect", { what: "compare" }]],
      "otp is only in the description.",
    ],
  );
  expect(onDemand(s, 0)).toEqual([]);
  expect(onDemand(s, 1)).toEqual(["api_inspect"]);
  // what is in front of the new tool stays as it was, for the cache of the server
  const names = (n: number) =>
    (s.bodies.at(n) as any).tools.map((t: any) => t.function.name);
  expect(names(1).filter((x: string) => x !== "api_inspect")).toEqual(names(0));
  const c = s.outputs()[1];
  expect(c).toMatch(/POST \/auth\/logout/);
  expect(c).toMatch(
    /otp only in the description|otp \(required\) only in the description/,
  );
  expect(c).toMatch(/AuthController\.me/);
}, 60_000);

describe("the database configuration of the project (8.5.1)", () => {
  it.skipIf(!hasPostgres)(
    "A: PostgreSQL, and the password is nowhere in what the model gets",
    async () => {
      const pg = await startPostgres();
      try {
        await writeProject(repo);
        fs.writeFileSync(
          path.join(repo, ".env"),
          `DATABASE_URL=postgres://owner:${encodeURIComponent(pg.password)}@127.0.0.1:${pg.port}/postgres\nJWT_SECRET=${CANARY}\n`,
        );
        const s = start("pa");
        await s.say(ASK.config.A, [
          [["db_find_config", {}]],
          [["db_use_config", {}]],
          "It is connected.",
        ]);
        expect((await m.list(ide)).length).toBe(0);
        const plan = await yes(s);
        expect(plan.shown).toMatchObject({
          connection: { host: "127.0.0.1", user: "owner", hasPassword: true },
        });
        expect(s.outputs()[1]).toMatch(/Connected to shop.*: PostgreSQL/);
        const everything =
          sent(s) +
          JSON.stringify(s.session()) +
          JSON.stringify(s.ledger()) +
          fs.readFileSync(path.join(tmp, "home", "databases.json"), "utf8");
        for (const x of [pg.password, encodeURIComponent(pg.password), CANARY])
          expect(everything.includes(x)).toBe(false);
        for (const d of await m.list(ide)) await m.remove(ide, d.id);
      } finally {
        pg.stop();
      }
    },
    60_000,
  );

  it("B: SQLite; a no is a no, and another way around it is not there", async () => {
    await writeProject(repo);
    const s = start("pb");
    await s.say(ASK.config.B, [
      [["db_use_config", {}]],
      [["db_inspect", { what: "overview" }]],
      "It has five tables.",
    ]);
    await yes(s);
    expect(s.outputs()[1]).toMatch(/ord_hdr\.user_id → usr_acc\.id/);
    for (const d of await m.list(ide)) await m.remove(ide, d.id);

    const no = start("pb2");
    await no.say(ASK.config.B, [[["db_use_config", {}]], "Fine."]);
    const c = calls(no).at(-1)!;
    await no.store.dispatch(
      cancelToolCallThunk({ toolCallId: c.toolCallId }) as any,
    );
    await no.store.dispatch(
      callToolById({ toolCallId: c.toolCallId, planId: planOf(c)!.id }) as any,
    );
    expect(calls(no).at(-1)!.status).toBe("canceled");
    expect(await m.list(ide)).toEqual([]);
  }, 60_000);

  it("C and D: several are told apart and none is chosen; discovery alone connects to nothing", async () => {
    await writeProject(repo);
    fs.writeFileSync(
      path.join(repo, ".env.production"),
      `DATABASE_URL=postgres://app:${CANARY}@db.shop.example/shop?sslmode=require\n`,
    );
    fs.writeFileSync(
      path.join(repo, ".env.example"),
      "DATABASE_URL=postgres://user:password@localhost/shop\n",
    );
    const s = start("pc");
    await s.say(ASK.config.C, [
      [["db_find_config", {}]],
      [["db_use_config", {}]],
      "Development is .env, by NODE_ENV.",
    ]);
    const [list, use] = s.outputs();
    expect(list).toMatch(/^AMBIGUOUS: 2 can be used/);
    expect(list).toMatch(
      /\.env\.production:DATABASE_URL: COMPLETE[\s\S]*Environment: Production \(inferred\)/,
    );
    expect(list).toMatch(/\.env\.example:DATABASE_URL: TEMPLATE/);
    expect(list).toMatch(/NODE_ENV in the same file says development/);
    // it was not said which one
    expect(use).toMatch(/Do not choose for the user/);
    expect(sent(s)).not.toContain(CANARY);
    expect(await m.list(ide)).toEqual([]);
  }, 60_000);
});
