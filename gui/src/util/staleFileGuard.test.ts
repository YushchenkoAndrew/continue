import type { IDE } from "core";
import { beforeEach, describe, expect, it } from "vitest";
import {
  recordFileKnowledge,
  resetFileKnowledge,
  staleFileRefusal,
} from "./staleFileGuard";

/**
 * A fake IDE that counts every call (each one is a message to the extension in the real app) and
 * the number of sequential rounds (calls that had to wait for an earlier one). The latency is
 * simulated, so the elapsed times are only a way to see rounds; the counts are exact.
 */
const LATENCY_MS = 4;

function fakeIde(dirs: string[], files: Map<string, string>) {
  const log: { name: string; start: number; end: number }[] = [];
  const t0 = performance.now();
  const call = async <T>(name: string, fn: () => T): Promise<T> => {
    const start = performance.now() - t0;
    await new Promise((r) => setTimeout(r, LATENCY_MS));
    const end = performance.now() - t0;
    log.push({ name, start, end });
    return fn();
  };
  const ide = {
    getWorkspaceDirs: () => call("getWorkspaceDirs", () => dirs),
    fileExists: (uri: string) => call("fileExists", () => files.has(uri)),
    readFile: (uri: string) =>
      call("readFile", () => {
        const c = files.get(uri);
        if (c === undefined) throw new Error("ENOENT " + uri);
        return c;
      }),
    getFileStats: (uris: string[]) =>
      call("getFileStats", () =>
        Object.fromEntries(
          uris.map((u) => [u, { lastModified: 1000, size: 1 }]),
        ),
      ),
  } as unknown as IDE;
  /** sequential rounds: a call that started after another one ended is in a later round */
  const rounds = () => {
    let r = 0;
    let boundary = -1;
    for (const c of [...log].sort((a, b) => a.start - b.start)) {
      if (c.start >= boundary - 0.5) {
        r++;
        boundary = c.end;
      } else boundary = Math.max(boundary, c.end);
    }
    return r;
  };
  return { ide, log, rounds, calls: () => log.length };
}

const ROOT = "file:///proj";
const F = `${ROOT}/src/a.ts`;
const SESSION = "s1";

describe("stale-file guard: behaviour", () => {
  beforeEach(() => resetFileKnowledge());

  it("refuses an edit when the file changed since the model last saw it, with the new content", async () => {
    const files = new Map([[F, "one\ntwo\n"]]);
    const f = fakeIde([ROOT], files);
    await recordFileKnowledge(f.ide, SESSION, "read_file", {
      filepath: "src/a.ts",
    });
    files.set(F, "one\nTWO\n");
    const msg = await staleFileRefusal(f.ide, SESSION, "replace_lines", {
      filepath: "src/a.ts",
    });
    expect(msg).toContain("changed since you last read or wrote it");
    expect(msg).toContain("TWO");
  });

  it("allows the edit when nothing changed (line-ending and trailing-space differences included)", async () => {
    const files = new Map([[F, "one\ntwo\n"]]);
    const f = fakeIde([ROOT], files);
    await recordFileKnowledge(f.ide, SESSION, "read_file", {
      filepath: "src/a.ts",
    });
    files.set(F, "one\r\ntwo\r\n\n");
    expect(
      await staleFileRefusal(f.ide, SESSION, "replace_lines", {
        filepath: "src/a.ts",
      }),
    ).toBeUndefined();
  });

  it("a file the model never saw is not compared", async () => {
    const f = fakeIde([ROOT], new Map([[F, "x"]]));
    expect(
      await staleFileRefusal(f.ide, SESSION, "replace_lines", {
        filepath: "src/a.ts",
      }),
    ).toBeUndefined();
  });

  it("a missing or deleted file never throws", async () => {
    const files = new Map([[F, "x"]]);
    const f = fakeIde([ROOT], files);
    await recordFileKnowledge(f.ide, SESSION, "read_file", {
      filepath: "src/a.ts",
    });
    files.delete(F);
    await expect(
      staleFileRefusal(f.ide, SESSION, "replace_lines", {
        filepath: "src/a.ts",
      }),
    ).resolves.toBeUndefined();
    await expect(
      recordFileKnowledge(f.ide, SESSION, "read_file", {
        filepath: "src/nope.ts",
      }),
    ).resolves.toBeUndefined();
  });

  it("with several workspace folders the first folder that has the file wins", async () => {
    const A = "file:///a";
    const B = "file:///b";
    const files = new Map([
      [`${B}/x.ts`, "in b"],
      [`${A}/y.ts`, "in a"],
    ]);
    const f = fakeIde([A, B], files);
    await recordFileKnowledge(f.ide, SESSION, "read_file", {
      filepath: "x.ts",
    });
    files.set(`${B}/x.ts`, "in b, changed");
    const msg = await staleFileRefusal(f.ide, SESSION, "replace_lines", {
      filepath: "x.ts",
    });
    expect(msg).toContain("changed");
  });

  it("a file created with known contents is recorded without reading it", async () => {
    const files = new Map([[F, "hello\n"]]);
    const f = fakeIde([ROOT], files);
    await recordFileKnowledge(f.ide, SESSION, "create_new_file", {
      filepath: "src/a.ts",
      contents: "hello\n",
    });
    expect(f.log.map((c) => c.name)).not.toContain("readFile");
    files.set(F, "hello\nformatted\n"); // format on save
    expect(
      await staleFileRefusal(f.ide, SESSION, "replace_lines", {
        filepath: "src/a.ts",
      }),
    ).toContain("changed since");
  });
});

describe("stale-file guard: IPC cost", () => {
  beforeEach(() => resetFileKnowledge());

  const report = (label: string, f: ReturnType<typeof fakeIde>) =>
    console.log(
      `IPCBENCH ${JSON.stringify({ label, calls: f.calls(), rounds: f.rounds() })}`,
    );

  it("read tool: bookkeeping after the call", async () => {
    const f = fakeIde([ROOT], new Map([[F, "x"]]));
    await recordFileKnowledge(f.ide, SESSION, "read_file", {
      filepath: "src/a.ts",
    });
    report("read_file (record)", f);
    expect(f.calls()).toBeLessThanOrEqual(4);
    expect(f.rounds()).toBeLessThanOrEqual(2);
  });

  it("edit tool: check before + bookkeeping after, one tool call", async () => {
    const files = new Map([[F, "x"]]);
    const f = fakeIde([ROOT], files);
    await recordFileKnowledge(f.ide, SESSION, "read_file", {
      filepath: "src/a.ts",
    });
    const before = { calls: f.calls(), rounds: f.rounds() };
    const f2 = fakeIde([ROOT], files);
    await staleFileRefusal(
      f2.ide,
      SESSION,
      "replace_lines",
      {
        filepath: "src/a.ts",
      },
      "tc1",
    );
    await recordFileKnowledge(
      f2.ide,
      SESSION,
      "replace_lines",
      {
        filepath: "src/a.ts",
      },
      "tc1",
    );
    report("replace_lines (guard + record)", f2);
    expect(before.calls).toBeGreaterThan(0);
    expect(f2.calls()).toBeLessThanOrEqual(5);
  });

  it("three read tools of one step, in parallel", async () => {
    const files = new Map([
      [`${ROOT}/a.ts`, "a"],
      [`${ROOT}/b.ts`, "b"],
      [`${ROOT}/c.ts`, "c"],
    ]);
    const f = fakeIde([ROOT], files);
    await Promise.all(
      ["a.ts", "b.ts", "c.ts"].map((p) =>
        recordFileKnowledge(f.ide, SESSION, "read_file", { filepath: p }),
      ),
    );
    report("3 parallel read_file", f);
    expect(f.log.filter((c) => c.name === "getWorkspaceDirs")).toHaveLength(1);
  });
});
