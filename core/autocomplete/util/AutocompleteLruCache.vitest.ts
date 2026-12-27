import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import AutocompleteLruCache from "./AutocompleteLruCache";

function fakeDb(
  rows: { key: string; value: string; timestamp: number }[] = [],
) {
  const deleted: string[] = [];
  const upserts: string[] = [];
  return {
    deleted,
    upserts,
    all: async () => rows,
    exec: async () => undefined,
    close: async () => undefined,
    run: async (sql: string, ...args: any[]) => {
      if (sql.startsWith("DELETE")) deleted.push(args[0]);
      if (sql.startsWith("INSERT")) upserts.push(args[0]);
    },
  } as any;
}

async function make(rows: Parameters<typeof fakeDb>[0] = []) {
  const db = fakeDb(rows);
  const cache = new AutocompleteLruCache(db);
  await (cache as any).loadFromDb();
  return { cache, db };
}

describe("AutocompleteLruCache", () => {
  let now = 1_000_000;
  beforeEach(() => {
    now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
  });
  afterEach(() => vi.restoreAllMocks());

  it("returns the rest of a completion for the text typed since", async () => {
    const { cache } = await make();
    await cache.put("const x = ", "alpha + beta;", "s");
    expect(await cache.get("const x = ", "s")).toBe("alpha + beta;");
    expect(await cache.get("const x = al", "s")).toBe("pha + beta;");
    expect(await cache.get("const x = alpha + beta", "s")).toBe(";");
  });

  it("reuses the earlier entry after backspacing", async () => {
    const { cache } = await make();
    await cache.put("const x = ", "alpha + beta;", "s");
    expect(await cache.get("const x = alp", "s")).toBe("ha + beta;");
    // user deletes back to "const x = a"
    expect(await cache.get("const x = a", "s")).toBe("lpha + beta;");
    expect(await cache.get("const x = ", "s")).toBe("alpha + beta;");
  });

  it("does not answer when the typed text diverged, or was typed completely", async () => {
    const { cache } = await make();
    await cache.put("const x = ", "alpha", "s");
    expect(await cache.get("const x = b", "s")).toBeUndefined();
    expect(await cache.get("const x = alpha", "s")).toBeUndefined();
  });

  it("never mixes scopes (model, suffix, language, prompt format)", async () => {
    const { cache } = await make();
    await cache.put("p", "one", "scopeA");
    expect(await cache.get("p", "scopeB")).toBeUndefined();
    expect(await cache.get("p", "scopeA")).toBe("one");
  });

  it("prefers the longest matching prefix", async () => {
    const { cache } = await make();
    await cache.put("ab", "cdefg", "s");
    await cache.put("abcd", "efXY", "s");
    // both entries match "abcde"; the more recent, longer one is used
    expect(await cache.get("abcde", "s")).toBe("fXY");
  });

  it("expires entries after the time to live", async () => {
    const { cache } = await make();
    await cache.put("p", "completion", "s");
    now += AutocompleteLruCache.ttlMs - 1;
    expect(await cache.get("p", "s")).toBe("completion");
    now += 2;
    expect(await cache.get("p", "s")).toBeUndefined();
    expect(cache.stats().expired).toBe(1);
    expect(cache.stats().entries).toBe(0);
  });

  it("evicts the least recently used entry beyond capacity", async () => {
    const { cache } = await make();
    const cap = (AutocompleteLruCache as any).capacity;
    (AutocompleteLruCache as any).capacity = 3;
    try {
      await cache.put("a", "1", "s");
      await cache.put("b", "2", "s");
      await cache.put("c", "3", "s");
      expect(await cache.get("a", "s")).toBe("1"); // a is now the most recently used
      await cache.put("d", "4", "s"); // evicts b
      expect(await cache.get("b", "s")).toBeUndefined();
      expect(await cache.get("a", "s")).toBe("1");
      expect(await cache.get("d", "s")).toBe("4");
      expect(cache.stats().evicted).toBe(1);
      expect(cache.stats().entries).toBe(3);
    } finally {
      (AutocompleteLruCache as any).capacity = cap;
    }
  });

  it("counts hits and misses and reports memory", async () => {
    const { cache } = await make();
    await cache.put("p", "completion", "s");
    await cache.get("p", "s");
    await cache.get("zzz", "s");
    const st = cache.stats();
    expect(st).toMatchObject({ hits: 1, misses: 1, entries: 1 });
    expect(st.approxBytes).toBeGreaterThan(0);
  });

  it("does not store empty completions", async () => {
    const { cache } = await make();
    await cache.put("p", "", "s");
    expect(cache.stats().entries).toBe(0);
  });

  it("loads only unexpired persisted entries and deletes the rest from the file", async () => {
    // what an earlier run wrote: one recent entry and one that is past its time
    const first = await make();
    now -= AutocompleteLruCache.ttlMs + 5;
    await first.cache.put("old", "v", "s");
    const oldTime = now;
    now += AutocompleteLruCache.ttlMs + 5;
    await first.cache.put("fresh", "v", "s");
    const [oldKey, freshKey] = [...(first.cache as any).cache.keys()];
    const fresh = { key: freshKey, value: "v", timestamp: now - 1000 };
    const old = { key: oldKey, value: "v", timestamp: oldTime };
    const { cache, db } = await make([fresh, old]);
    expect(await cache.get("fresh", "s")).toBe("v");
    expect(await cache.get("old", "s")).toBeUndefined();
    await cache.flush();
    expect(db.deleted).toContain(old.key);
  });

  it("clear() forgets everything", async () => {
    const { cache } = await make();
    await cache.put("p", "completion", "s");
    await cache.clear();
    expect(await cache.get("p", "s")).toBeUndefined();
    expect(cache.stats().entries).toBe(0);
  });

  it("looks only at the entries of the scope (fast with many scopes)", async () => {
    const { cache } = await make();
    for (let i = 0; i < 900; i++)
      await cache.put(`prefix${i}`, `value${i}`, `scope${i}`);
    const t0 = performance.now();
    for (let i = 0; i < 2000; i++) await cache.get("prefix450x", "scope450");
    expect(performance.now() - t0).toBeLessThan(200);
  });

  it("keeps no source code from before the cursor in memory or on disk", async () => {
    const { cache, db } = await make();
    await cache.put("const internalCustomerName = ", "lookup(id);", "s");
    await cache.flush();
    const stored = JSON.stringify([...(cache as any).cache]);
    expect(stored).not.toContain("internalCustomerName");
    expect(db.upserts.join()).not.toContain("internalCustomerName");
    expect(await cache.get("const internalCustomerName = loo", "s")).toBe(
      "kup(id);",
    );
  });

  it("deletes rows written in the old format, which held source code", async () => {
    const legacy = { key: "s\u0000const x = ", value: "v", timestamp: now };
    const { cache, db } = await make([legacy]);
    expect(cache.stats().entries).toBe(0);
    await cache.flush();
    expect(db.deleted).toContain(legacy.key);
  });

  it("keeps entries that look like they hold a credential off the disk", async () => {
    const { cache, db } = await make();
    await cache.put('const apiKey = "', 'sk-abcdefghijklmnopqrstuv";', "s");
    await cache.put("const n = ", "42;", "s");
    await cache.flush();
    expect(db.upserts).toHaveLength(1);
    // still usable for the rest of the session
    expect(await cache.get('const apiKey = "', "s")).toContain("sk-");
  });

  it("drops the entries that used a saved file as context, and only those", async () => {
    const { cache } = await make();
    await cache.put("a", "1", "s", ["file:///ws/types.ts"]);
    await cache.put("b", "2", "s", ["file:///ws/other.ts"]);
    await cache.put("c", "3", "s");
    expect(await cache.invalidateForFile("file:///ws/types.ts")).toBe(1);
    expect(await cache.get("a", "s")).toBeUndefined();
    expect(await cache.get("b", "s")).toBe("2");
    expect(await cache.get("c", "s")).toBe("3");
  });

  it("honours the retention time and writes nothing when persistence is off", async () => {
    const { cache, db } = await make();
    const sql: string[] = [];
    const run = db.run;
    db.run = async (q: string, ...args: any[]) => {
      sql.push(q);
      return run(q, ...args);
    };
    cache.configure({ persist: false, retentionMinutes: 1 });
    await cache.put("p", "completion", "s");
    await cache.flush();
    expect(db.upserts).toHaveLength(0);
    await vi.waitFor(() => expect(sql).toContain("DELETE FROM cache"));
    now += 61_000;
    expect(await cache.get("p", "s")).toBeUndefined();
    cache.configure({});
    expect(AutocompleteLruCache.ttlMs).toBe(30 * 60 * 1000);
  });
});
