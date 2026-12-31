import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import sqlite3 from "sqlite3";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const home = vi.hoisted(() => {
  const dir = require("node:fs").realpathSync(
    require("node:fs").mkdtempSync(require("node:os").tmpdir() + "/dbman-"),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  require("node:fs").mkdirSync(dir + "/home");
  return dir as string;
});

import { DatabaseManager } from "./manager";
import { limits, setLimits } from "./store";
import { testIde } from "./testIde";

const work = path.join(home, "work");
const { ide, secrets } = testIde(work);
const store = path.join(home, "home", "databases.json");
const makeDb = (f: string) =>
  new Promise((r) => {
    const db = new sqlite3.Database(f);
    db.exec("CREATE TABLE a (x); INSERT INTO a VALUES (1)", () => db.close(r));
  });
const pg = {
  name: "Shop",
  kind: "postgres" as const,
  host: "127.0.0.1",
  port: 1,
  user: "me",
  database: "shop",
};

let m: DatabaseManager;
beforeEach(async () => {
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(path.join(work, "data"), { recursive: true });
  fs.rmSync(store, { force: true });
  for (const k of Object.keys(secrets)) delete secrets[k];
  await makeDb(path.join(work, "data/shop.db"));
  m = new (DatabaseManager as any)();
});
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

describe("connections of the user", () => {
  it("the password is with the editor and nowhere else", async () => {
    const p = await m.save(
      ide,
      { ...pg, password: "in-the-wrong-field" } as any,
      "hunter22",
    );
    const raw = fs.readFileSync(store, "utf8");
    expect(raw).not.toMatch(/hunter22|in-the-wrong-field/);
    expect(fs.statSync(store).mode & 0o777).toBe(0o600);
    expect(Object.values(secrets)).toEqual(["hunter22"]);
    const [info] = await m.list(ide);
    expect(info).toMatchObject({
      name: "Shop",
      hasPassword: true,
      status: "not-connected",
      access: "read",
    });
    expect(JSON.stringify(info)).not.toContain("hunter22");
    // changed without a new password: it stays; an empty one removes it
    await m.save(ide, { ...p, access: "write" });
    expect((await m.list(ide))[0]).toMatchObject({
      access: "write",
      hasPassword: true,
    });
    await m.remove(ide, p.id);
    expect(await m.list(ide)).toEqual([]);
    expect(Object.values(secrets).filter(Boolean)).toEqual([]);
  });

  it.each([
    [{ ...pg, host: "postgres://me:pw@host/db" }, /not a connection string/],
    [{ ...pg, name: "a/b" }, /name can have/],
    [{ ...pg, port: 99999 }, /port/],
    [{ ...pg, user: "" }, /user/],
    [{ name: "x", kind: "sqlite" as const, file: "rel.db" }, /whole path/],
  ])("%j is refused", async (p, why) => {
    await expect(m.save(ide, p, "x")).rejects.toThrow(why);
    expect(secrets).toEqual({});
  });

  it("two of the same name are refused; one of another workspace is not shown", async () => {
    await m.save(ide, pg);
    await expect(m.save(ide, { ...pg, name: "shop" })).rejects.toThrow(
      "already",
    );
    await m.save(ide, { ...pg, name: "Other", workspace: "file:///elsewhere" });
    expect((await m.list(ide)).map((c) => c.name)).toEqual(["Shop"]);
  });

  it("a failed connection is remembered with its reason, a test keeps nothing", async () => {
    await m.save(ide, pg, "hunter22");
    await expect(m.connect(ide, "shop")).rejects.toThrow(
      "No connection to 127.0.0.1:1",
    );
    expect((await m.list(ide))[0]).toMatchObject({
      status: "error",
      error: expect.stringContaining("ECONNREFUSED"),
    });
    await expect(
      m.test(ide, { ...pg, id: "", access: "read" }, "x"),
    ).rejects.toThrow("No connection");
    expect(
      await m.test(ide, {
        id: "",
        name: "f",
        kind: "sqlite",
        access: "read",
        file: path.join(work, "data/shop.db"),
      }),
    ).toContain("SQLite 3");
    expect(await m.list(ide)).toHaveLength(1);
  });

  it("a file of the workspace can be opened by its path; nothing outside of it", async () => {
    const c = await m.connectFile(ide, "data/shop.db");
    expect(c.profile).toMatchObject({ name: "shop", access: "read" });
    expect((await m.current(ide)).profile.id).toBe(c.profile.id);
    expect(fs.existsSync(store)).toBe(false);
    expect((await m.connectFile(ide, "./data/shop.db")).profile.id).toBe(
      c.profile.id,
    );
    await makeDb(path.join(home, "outside.db"));
    fs.symlinkSync(path.join(home, "outside.db"), path.join(work, "link.db"));
    for (const f of [
      "../outside.db",
      path.join(home, "outside.db"),
      "link.db",
      "nope.db",
    ])
      await expect(m.connectFile(ide, f)).rejects.toThrow("no ");
  });

  it("which one is meant: the named, the active, else it says what there is", async () => {
    await expect(m.current(ide)).rejects.toThrow("none is set up");
    await m.save(ide, pg);
    await expect(m.current(ide)).rejects.toThrow(
      "Call db_connect with one of: Shop",
    );
    await expect(m.current(ide, "nope")).rejects.toThrow(
      'no connection "nope". There are: Shop',
    );
    await expect(m.current(ide, "Shop")).rejects.toThrow("is not connected");
  });

  it("queries wait for their turn, are recorded, and can be stopped by their id or their call", async () => {
    setLimits({ concurrent: 1, rows: 999_999, seconds: -1 });
    expect(limits()).toMatchObject({ concurrent: 1, rows: 5000, seconds: 30 });
    const c = await m.connectFile(ide, "data/shop.db");
    let most = 0;
    let now = 0;
    const job = async () => {
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 20));
      now--;
      return 1;
    };
    await Promise.all(
      [1, 2, 3].map((i) => m.run(c, { sql: `SELECT ${i}` }, job, () => 5)),
    );
    expect(most).toBe(1);
    expect(m.history()[0]).toMatchObject({
      sql: "SELECT 3",
      state: "done",
      rows: 5,
    });
    const endless =
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT max(i) FROM n";
    const p = m.run(c, { sql: endless, toolCallId: "call-1" }, (signal) =>
      c.driver.read(endless, [], {
        limit: 1,
        timeoutMs: 20_000,
        maxChars: 100,
        signal,
      }),
    );
    setTimeout(() => m.cancel("call-1"), 100);
    await expect(p).rejects.toThrow("Cancelled");
    expect(m.history()[0].state).toBe("cancelled");
    expect(m.cancel("call-1")).toBe(false);
  });
});
