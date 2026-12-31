import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

// connections are one file of the user: not the same one as in the tests that run next to this
vi.hoisted(() => {
  const nodeFs = require("node:fs");
  process.env.CONTINUE_GLOBAL_DIR = nodeFs.mkdtempSync(
    require("node:path").join(require("node:os").tmpdir(), "db-home-"),
  );
});

import type { ContextItem } from "../..";
import { DatabaseManager } from "../../database/manager";
import {
  LEGACY,
  TYPEORM,
  writeFiles,
} from "../../database/project/testProjects";
import { projectIde } from "../../database/testIde";
import {
  hasPostgres,
  startPostgres,
  TestServer,
} from "../../database/testServer";
import { writeShop } from "../../database/testShop";
import { walkDirCache } from "../../indexing/walkDir";
import { getContinueGlobalPath } from "../../util/paths";
import { checkCall, runCall } from "../approval/boundary";
import { dropPlan } from "../approval/registry";
import type { ExecutionPlan } from "../approval/plan";
import { getBaseToolDefinitions } from "..";
import { forgetIndexes } from "../projectIndex/projectIndex";

const tools = getBaseToolDefinitions();
const m = DatabaseManager.getInstance();
let pg: TestServer | undefined;
let n = 0;
/** All that the model, the chat, the log and the disk have got. */
const seen: string[] = [];
const secrets = new Set<string>();

beforeAll(async () => {
  if (hasPostgres) pg = await startPostgres();
  for (const k of ["log", "warn", "error", "info", "debug"] as const)
    vi.spyOn(console, k).mockImplementation(
      (...a) => void seen.push(a.map(String).join(" ")),
    );
}, 60_000);
afterAll(() => {
  pg?.stop();
  vi.restoreAllMocks();
});

function world(files: Record<string, string>) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "use-")));
  writeFiles(dir, files);
  forgetIndexes();
  walkDirCache.invalidate();
  const { ide, secrets: kept } = projectIde(dir);
  const call = async (
    name: string,
    args: Record<string, unknown> = {},
    o: { say?: "yes" | "no" | "auto"; between?: () => void; id?: string } = {},
  ) => {
    const tool = tools.find((t) => t.function.name === name)!;
    const id = o.id ?? `c${++n}`;
    const config: any = {
      tools,
      selectedModelByRole: { chat: { contextLength: 32768 } },
    };
    let processed: any;
    try {
      processed = await checkCall(tool, args, ide, id);
    } catch (e) {
      seen.push((e as Error).message);
      return { error: (e as Error).message, text: "" };
    }
    const base =
      o.say === "auto" ? "allowedWithoutPermission" : tool.defaultToolPolicy!;
    const policy = tool.evaluateToolCallPolicy?.(base, args, processed) ?? base;
    const plan = processed?.plan as ExecutionPlan | undefined;
    o.between?.();
    if (o.say === "no") {
      dropPlan(id);
      return { error: "", text: "", plan, policy };
    }
    const r: any = await runCall(
      tool,
      {
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
      { ide, config, tool, toolCallId: id, fetch } as any,
      o.say === "auto"
        ? { auto: true }
        : { planId: plan?.id, fingerprint: plan?.fingerprint },
    );
    const text = (r.contextItems as ContextItem[])
      .map((i) => i.content)
      .join("\n");
    seen.push(text, r.errorMessage ?? "", JSON.stringify([plan, r.ask]));
    return {
      text,
      error: r.errorMessage as string | undefined,
      plan,
      policy,
      ask: r.ask as ExecutionPlan | undefined,
    };
  };
  const touch = (f: string, text: string) => {
    fs.writeFileSync(path.join(dir, f), text);
    const t = new Date(Date.now() + 5000 * ++n);
    fs.utimesSync(path.join(dir, f), t, t);
  };
  return { dir, ide, kept, call, touch };
}
/** Nothing that has been given out may have a secret in it, in any of its forms. */
function nothingLeaked() {
  const files = ["databases.json"]
    .map((f) => path.join(getContinueGlobalPath(), f))
    .filter((f) => fs.existsSync(f))
    .map((f) => fs.readFileSync(f, "utf8"));
  const all = [...seen, ...files, JSON.stringify(m.history())].join("\n");
  for (const s of secrets)
    for (const form of [
      s,
      encodeURIComponent(s),
      Buffer.from(s).toString("base64"),
      JSON.stringify(s).slice(1, -1),
    ])
      expect(all.includes(form), `leaked`).toBe(false);
}
beforeEach(() => void (seen.length = 0));

describe.skipIf(!hasPostgres)(
  "the PostgreSQL that a project is configured for",
  () => {
    const url = (o: { password?: string; db?: string; port?: number } = {}) =>
      `postgres://owner:${encodeURIComponent(o.password ?? pg!.password)}@127.0.0.1:${o.port ?? pg!.port}/${o.db ?? "postgres"}`;
    beforeAll(() => void secrets.add(pg!.password));

    it("is found, shown, approved, connected read-only, and understood with the project", async () => {
      pg!.create("focal");
      const w = world({
        ...TYPEORM,
        ".env": `NODE_ENV=development\nDATABASE_URL=${url({ db: "focal" })}\n`,
        "src/data-source.ts": `import { DataSource } from "typeorm";\nexport const source = new DataSource({ type: "postgres", url: process.env.DATABASE_URL });\n`,
      });
      const found = await w.call("db_find_config");
      expect(found.policy).toBe("allowedWithoutPermission");
      expect(found.text).toContain(
        'One can be used: db_use_config config=".env:DATABASE_URL"',
      );
      expect(found.text).toMatch(
        /PostgreSQL, host 127\.0\.0\.1:\d+, database focal, username: available, password: available, SSL: disabled/,
      );
      expect(found.text).toContain(
        "Environment: Development (inferred); Development: NODE_ENV in the same file says development",
      );
      expect(found.text).toMatch(
        /From: src\/data-source\.ts:2, \.env:2; variables DATABASE_URL/,
      );
      // the name of the user is for the user
      expect(found.text).not.toContain("owner");
      expect((await m.list(w.ide)).length).toBe(0);

      const used = await w.call("db_use_config");
      expect(used.policy).toBe("allowedWithPermission");
      expect(used.plan).toMatchObject({
        kind: "connection",
        approve: "Connect",
        shown: {
          connection: {
            host: "127.0.0.1",
            database: "focal",
            user: "owner",
            hasPassword: true,
            environment: "Development",
            warnings: [],
          },
        },
      });
      expect(used.text).toMatch(
        /Connected to use-\w+ development: PostgreSQL .*Read-only/s,
      );
      expect(used.text).toContain("db_project");
      const c = await m.current(w.ide);
      expect(c.profile).toMatchObject({
        access: "read",
        source: { config: ".env:DATABASE_URL" },
        workspace: expect.stringContaining(path.basename(w.dir)),
      });
      await c.driver.write(
        LEGACY.map((sql) => ({ sql, values: [] })),
        { timeoutMs: 5000 },
      );
      expect(
        (await w.call("db_project", { what: "table", table: "Order" })).text,
      ).toMatch(
        /ord_hdr\.user_id → usr_acc\.id: foreign key and application agree/,
      );
      expect(
        (await w.call("db_schematic", { from: "UserAccount", to: "Order" }))
          .text,
      ).toContain("ord_hdr.user_id = usr_acc.id");
      // writing stays what the user has to allow in the settings
      expect(
        (
          await w.call("db_write", {
            statements: [{ sql: "DELETE FROM ord_item" }],
          })
        ).error,
      ).toMatch(/read-only/);
      // it is known by now
      expect((await w.call("db_find_config")).text).toContain(
        "it is set up: db_connect connection=",
      );
      expect((await w.call("db_use_config")).error).toMatch(
        /approved already: db_connect/,
      );
      nothingLeaked();
    });

    it("is not used without a yes, whatever is set", async () => {
      const w = world({ ".env": `DATABASE_URL=${url()}` });
      const no = await w.call("db_use_config", {}, { say: "no" });
      expect(no.plan).toBeDefined();
      const auto = await w.call("db_use_config", {}, { say: "auto" });
      expect(auto.policy).toBe("allowedWithPermission");
      expect(auto.ask?.kind).toBe("connection");
      expect(auto.text).toBe("");
      // another configuration than the one on the card
      const swapped = await w.call(
        "db_use_config",
        {},
        {
          between: () =>
            w.touch(".env", `DATABASE_URL=${url({ db: "template1" })}`),
        },
      );
      expect(swapped.ask?.kind).toBe("connection");
      expect(swapped.text).toBe("");
      // the same place with another password is another one as well, and nothing says why
      const other = await w.call(
        "db_use_config",
        {},
        {
          between: () =>
            w.touch(
              ".env",
              `DATABASE_URL=${url({ db: "template1", password: "Other-S3cret" })}`,
            ),
        },
      );
      secrets.add("Other-S3cret");
      expect(other.ask).toBeDefined();
      expect(await m.list(w.ide)).toEqual([]);
      nothingLeaked();
    });

    it("changes are noticed: the old values are not used any more", async () => {
      const w = world({ ".env": `DATABASE_URL=${url()}` });
      await w.call("db_use_config");
      expect(
        (await w.call("db_query", { sql: "SELECT 1 AS one" })).text,
      ).toContain("one");
      // the file has another time, but says the same
      w.touch(".env", `# a note\nDATABASE_URL=${url()}`);
      expect(
        (await w.call("db_query", { sql: "SELECT 2 AS two" })).text,
      ).toContain("two");
      pg!.create("moved");
      w.touch(".env", `DATABASE_URL=${url({ db: "moved" })}`);
      const q = await w.call("db_query", { sql: "SELECT 3 AS three" });
      expect(q.error).toMatch(
        /\.env:DATABASE_URL has changed since the user approved/,
      );
      expect(q.text).not.toContain("three");
      const [d] = await m.list(w.ide);
      expect(d.status).toBe("error");
      expect(
        (await w.call("db_connect", { connection: d.name })).error,
      ).toMatch(/has changed since/);
      const again = await w.call("db_use_config");
      expect(again.plan).toMatchObject({
        title: "Connect with the new values",
        shown: { connection: { update: true, database: "moved" } },
      });
      expect(
        (await w.call("db_query", { sql: "SELECT current_database() AS db" }))
          .text,
      ).toContain("moved");
      // the same connection, not one more
      expect((await m.list(w.ide)).map((x) => x.id)).toEqual([d.id]);
      // and after the editor was started again
      await m.disconnect(d.id);
      expect(
        (await w.call("db_connect", { connection: d.name })).text,
      ).toContain("Connected");
      fs.rmSync(path.join(w.dir, ".env"));
      expect((await w.call("db_query", { sql: "SELECT 1" })).error).toMatch(
        /not there any more/,
      );
      nothingLeaked();
    });

    it("what the user has set up himself is not overwritten", async () => {
      const w = world({
        ".env": `DATABASE_URL=${url({ password: "Not-The-S3cret" })}`,
      });
      secrets.add("Not-The-S3cret");
      const mine = await m.save(
        w.ide,
        {
          name: "mine",
          kind: "postgres",
          host: "localhost",
          port: pg!.port,
          database: "postgres",
          user: "owner",
          ssl: "off",
          access: "write",
        },
        pg!.password,
      );
      expect((await w.call("db_find_config")).text).toContain(
        "Set up already as the connection mine",
      );
      expect((await w.call("db_use_config")).error).toMatch(
        /set up already, as mine: db_connect connection="mine"/,
      );
      expect((await m.list(w.ide)).find((x) => x.id === mine.id)).toMatchObject(
        { access: "write" },
      );
      expect(w.kept[`database-${mine.id}`]).toBe(pg!.password);
      await m.remove(w.ide, mine.id);
      nothingLeaked();
    });

    it("a connection that fails says why without the password, and leaves nothing behind", async () => {
      secrets.add("Wrong-S3cret%21");
      const w = world({
        ".env": `DATABASE_URL=${url({ password: "Wrong-S3cret%21" })}`,
        "b/package.json": "{}",
        "b/.env": `DATABASE_URL=${url({ port: 1 })}`,
      });
      const bad = await w.call("db_use_config", { config: ".env" });
      expect(bad.error).toMatch(/password|login/i);
      const gone = await w.call("db_use_config", {
        config: "b/.env:DATABASE_URL",
      });
      expect(gone.error).toBeTruthy();
      expect(await m.list(w.ide)).toEqual([]);
      expect(Object.values(w.kept).filter(Boolean)).toEqual([]);
      nothingLeaked();
    });

    it("several are the user's choice", async () => {
      const w = world({
        ".env": `DATABASE_URL=${url()}`,
        ".env.production": `DATABASE_URL=${url({ db: "template1" })}`,
        ".env.example": "DATABASE_URL=postgres://user:password@localhost/x",
      });
      const t = (await w.call("db_find_config")).text;
      expect(t).toMatch(
        /^AMBIGUOUS: 2 can be used \(\.env:DATABASE_URL Development, \.env\.production:DATABASE_URL Production\)/,
      );
      expect(t).toMatch(/\.env\.example:DATABASE_URL: TEMPLATE/);
      expect((await w.call("db_use_config")).error).toMatch(
        /Several databases are configured: .* Do not choose for the user/,
      );
      expect(
        (await w.call("db_use_config", { config: ".env.example" })).error,
      ).toMatch(/cannot be used, it is TEMPLATE/);
      expect(
        (
          await w.call(
            "db_use_config",
            { config: ".env.production" },
            { say: "no" },
          )
        ).plan,
      ).toMatchObject({
        shown: {
          connection: {
            warnings: ["This looks like the production database."],
          },
        },
      });
      expect(
        (await w.call("db_find_config", { search: "production" })).text,
      ).not.toContain("TEMPLATE");
      nothingLeaked();
    });

    it("Stop ends an attempt, and nothing is kept", async () => {
      const net = await import("node:net");
      // it takes the connection and says nothing
      const mute = net.createServer(() => undefined);
      const port = await new Promise<number>((r) =>
        mute.listen(0, "127.0.0.1", () => r((mute.address() as any).port)),
      );
      const w = world({ ".env": `DATABASE_URL=${url({ port })}` });
      const id = "stop-me";
      const began = Date.now();
      const p = w.call("db_use_config", {}, { id });
      const t = setInterval(() => m.cancel(id), 50);
      const r = await p;
      clearInterval(t);
      expect(r.error).toMatch(/Cancelled/);
      expect(Date.now() - began).toBeLessThan(5000);
      expect(await m.list(w.ide)).toEqual([]);
      mute.close();
      nothingLeaked();
    });
  },
);

describe("the SQLite file that a project is configured for", () => {
  it("is found where the project looks for it, and opened to read only", async () => {
    const w = world({
      "prisma/schema.prisma":
        'datasource db {\n  provider = "sqlite"\n  url = "file:../data/shop.db"\n}\n',
    });
    await writeShop(w.dir);
    walkDirCache.invalidate();
    const r = await w.call("db_use_config");
    expect(r.plan).toMatchObject({
      shown: {
        connection: {
          kind: "sqlite",
          file: "data/shop.db",
          warnings: [expect.stringMatching(/not known whether/)],
        },
      },
    });
    expect(r.text).toMatch(
      /Connected to use-\w+: SQLite.*Read-only.*customers/s,
    );
    expect((await w.call("db_inspect", { what: "overview" })).text).toContain(
      "orders.customer_id → customers.id",
    );
    await Promise.all((await m.list(w.ide)).map((d) => m.remove(w.ide, d.id)));
  });
  it("is not made when it is missing, and a file outside is said on the card", async () => {
    const out = world({});
    const far = await writeShop(out.dir);
    const w = world({
      ".env": "DATABASE_PATH=./none.db",
      "x/package.json": "{}",
      "x/.env": `DB_PATH=${far}`,
    });
    expect((await w.call("db_find_config")).text).toContain(
      "The file does not exist. It is not created",
    );
    expect((await w.call("db_use_config", { config: ".env" })).error).toMatch(
      /INVALID/,
    );
    expect(fs.existsSync(path.join(w.dir, "none.db"))).toBe(false);
    const r = await w.call("db_use_config", { config: "x/.env" });
    expect(r.plan).toMatchObject({
      shown: {
        connection: {
          outside: true,
          file: far,
          warnings: expect.arrayContaining([
            "The file is outside of the workspace.",
          ]),
        },
      },
    });
    expect(r.text).toContain("Connected");
    await Promise.all((await m.list(w.ide)).map((d) => m.remove(w.ide, d.id)));
  });
});
