import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BoundedAppendLog,
  DevDataSettings,
  readDevDataSettings,
} from "./devDataWriter";

describe("readDevDataSettings", () => {
  it("defaults to metrics only, 10 MB, 3 files", () => {
    expect(readDevDataSettings({})).toEqual({
      mode: "metrics",
      maxFileBytes: 10 * 1024 * 1024,
      maxFiles: 3,
      paths: "off",
    });
  });

  it("full logging needs the explicit value; anything unknown stays safe", () => {
    expect(readDevDataSettings({ CONTINUE_DEV_DATA_LOG: "full" }).mode).toBe(
      "full",
    );
    expect(readDevDataSettings({ CONTINUE_DEV_DATA_LOG: " FULL " }).mode).toBe(
      "full",
    );
    expect(readDevDataSettings({ CONTINUE_DEV_DATA_LOG: "1" }).mode).toBe(
      "metrics",
    );
    expect(readDevDataSettings({ CONTINUE_DEV_DATA_LOG: "true" }).mode).toBe(
      "metrics",
    );
    expect(readDevDataSettings({ CONTINUE_DEV_DATA_LOG: "off" }).mode).toBe(
      "off",
    );
  });

  it("limits are clamped and garbage falls back to the defaults", () => {
    const s = readDevDataSettings({
      CONTINUE_DEV_DATA_MAX_MB: "0",
      CONTINUE_DEV_DATA_MAX_FILES: "999",
    });
    expect(s.maxFileBytes).toBeGreaterThan(0);
    expect(s.maxFiles).toBe(20);
    const g = readDevDataSettings({
      CONTINUE_DEV_DATA_MAX_MB: "lots",
      CONTINUE_DEV_DATA_MAX_FILES: "",
    });
    expect(g.maxFileBytes).toBe(10 * 1024 * 1024);
    expect(g.maxFiles).toBe(3);
  });
});

describe("BoundedAppendLog", () => {
  let dir: string;
  const settings =
    (over: Partial<DevDataSettings> = {}): (() => DevDataSettings) =>
    () => ({
      mode: "metrics",
      paths: "off",
      maxFileBytes: 1000,
      maxFiles: 3,
      ...over,
    });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "devdata-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("returns before anything is written (never blocks the caller)", async () => {
    const log = new BoundedAppendLog({ settings: settings() });
    const file = path.join(dir, "a.jsonl");
    log.write(file, "one");
    expect(fs.existsSync(file)).toBe(false); // write() only queued it
    await log.flush();
    expect(fs.readFileSync(file, "utf8")).toBe("one\n");
  });

  it("keeps order and loses nothing under a burst", async () => {
    const log = new BoundedAppendLog({
      settings: settings({ maxFileBytes: 10_000_000 }),
    });
    const file = path.join(dir, "a.jsonl");
    for (let i = 0; i < 500; i++) log.write(file, `line ${i}`);
    await log.flush();
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(500);
    expect(lines[0]).toBe("line 0");
    expect(lines[499]).toBe("line 499");
  });

  it("rotates at the size limit and keeps only maxFiles files", async () => {
    const log = new BoundedAppendLog({
      settings: settings({ maxFileBytes: 100, maxFiles: 3 }),
    });
    const file = path.join(dir, "a.jsonl");
    for (let i = 0; i < 60; i++)
      log.write(file, `entry-${String(i).padStart(3, "0")}-xxxxxxxxxx`);
    await log.flush();
    const names = fs.readdirSync(dir).sort();
    expect(names).toEqual(["a.jsonl", "a.jsonl.1", "a.jsonl.2"]);
    for (const n of names) {
      expect(fs.statSync(path.join(dir, n)).size).toBeLessThanOrEqual(100);
    }
    // newest data is in the live file
    expect(fs.readFileSync(file, "utf8")).toContain("entry-059");
    expect(log.counts.rotations).toBeGreaterThan(2);
  });

  it("maxFiles=1 keeps a single file", async () => {
    const log = new BoundedAppendLog({
      settings: settings({ maxFileBytes: 100, maxFiles: 1 }),
    });
    const file = path.join(dir, "a.jsonl");
    for (let i = 0; i < 30; i++) log.write(file, `entry-${i}-xxxxxxxxxxxxxxxx`);
    await log.flush();
    expect(fs.readdirSync(dir)).toEqual(["a.jsonl"]);
  });

  it("a file that is already over the limit is rotated on the next write", async () => {
    const file = path.join(dir, "a.jsonl");
    fs.writeFileSync(file, "x".repeat(900) + "\n");
    const log = new BoundedAppendLog({
      settings: settings({ maxFileBytes: 950 }),
    });
    log.write(file, "y".repeat(100));
    await log.flush();
    expect(fs.existsSync(file + ".1")).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe("y".repeat(100) + "\n");
  });

  it("the queue is bounded: the oldest lines are dropped, memory stays capped", async () => {
    const log = new BoundedAppendLog({
      settings: settings({ maxFileBytes: 10_000_000 }),
      maxQueueBytes: 1000,
    });
    const file = path.join(dir, "a.jsonl");
    for (let i = 0; i < 100; i++)
      log.write(file, `${String(i).padStart(3, "0")}${"z".repeat(97)}`);
    await log.flush();
    const lines = fs.readFileSync(file, "utf8").trim().split("\n");
    expect(lines.length).toBeLessThanOrEqual(10);
    expect(lines.at(-1)!.startsWith("099")).toBe(true);
    expect(log.counts.dropped).toBeGreaterThan(80);
  });

  it("a single line larger than the queue is dropped, not stored", async () => {
    const log = new BoundedAppendLog({
      settings: settings(),
      maxQueueBytes: 50,
    });
    const file = path.join(dir, "a.jsonl");
    log.write(file, "q".repeat(500));
    await log.flush();
    expect(fs.existsSync(file)).toBe(false);
    expect(log.counts.dropped).toBe(1);
  });

  it("mode off writes nothing", async () => {
    const log = new BoundedAppendLog({ settings: settings({ mode: "off" }) });
    const file = path.join(dir, "a.jsonl");
    log.write(file, "nope");
    await log.flush();
    expect(fs.existsSync(file)).toBe(false);
  });

  it("disk failures never throw, then back off, then recover", async () => {
    let t = 1000;
    let failing = true;
    const real = fs.promises;
    const fsImpl = {
      promises: {
        stat: real.stat.bind(real),
        rename: real.rename.bind(real),
        unlink: real.unlink.bind(real),
        appendFile: vi.fn(async (f: any, d: any) => {
          if (failing) throw new Error("ENOSPC");
          return real.appendFile(f, d);
        }),
      },
    };
    const log = new BoundedAppendLog({
      settings: settings({ maxFileBytes: 10_000_000 }),
      fsImpl: fsImpl as any,
      now: () => t,
    });
    const file = path.join(dir, "a.jsonl");
    expect(() => {
      for (let i = 0; i < 10; i++) log.write(file, `l${i}`);
    }).not.toThrow();
    await log.flush();
    expect(fsImpl.promises.appendFile.mock.calls.length).toBeLessThanOrEqual(3);
    expect(log.counts.failures).toBe(3);

    // during the pause lines are dropped without touching the disk
    const calls = fsImpl.promises.appendFile.mock.calls.length;
    log.write(file, "during-pause");
    await log.flush();
    expect(fsImpl.promises.appendFile.mock.calls.length).toBe(calls);

    // after the pause, with a working disk, logging resumes
    failing = false;
    t += 61_000;
    log.write(file, "after");
    await log.flush();
    expect(fs.readFileSync(file, "utf8")).toBe("after\n");
  });

  it("many files: each is limited on its own", async () => {
    const log = new BoundedAppendLog({
      settings: settings({ maxFileBytes: 100, maxFiles: 2 }),
    });
    for (let i = 0; i < 40; i++) {
      log.write(path.join(dir, "a.jsonl"), `a-${i}-xxxxxxxxxxxxxxxxxxxx`);
      log.write(path.join(dir, "b.jsonl"), `b-${i}-xxxxxxxxxxxxxxxxxxxx`);
    }
    await log.flush();
    expect(fs.readdirSync(dir).sort()).toEqual([
      "a.jsonl",
      "a.jsonl.1",
      "b.jsonl",
      "b.jsonl.1",
    ]);
  });
});
