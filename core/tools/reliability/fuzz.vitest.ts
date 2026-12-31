/**
 * Many small random cases with a known right answer, the same ones on every run: when one fails, its
 * number says which. They are kept small so that the suite stays quick; FUZZ=20 makes twenty times as many.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runSql } from "../../database/testShop";
import { oneStatement, quoted, SqlError } from "../../database/sql";
import { connectSqlite } from "../../database/sqlite";
import { DatasetStore } from "../../datasets/store";
import {
  parsePatch,
  PatchError,
  planUpdate,
} from "../../edit/applyPatch/applyPatch";
import { looksLikeLiteralSearch } from "../../util/regexValidator";
import { maskSecrets } from "../approval/plan";
import { shellSteps } from "../approval/shellWords";
import { parseToolCallArgs } from "../parseArgs";
import { worldIde } from "./world";

const TIMES = Number(process.env.FUZZ ?? 1);
/** Not a good generator, but the same everywhere. */
function dice(seed: number) {
  let r = (seed * 7919 + 17) % 2147483647;
  const next = () => (r = (r * 48271) % 2147483647) / 2147483647;
  const upTo = (n: number) => Math.floor(next() * n);
  const one = <X>(l: X[]): X => l[upTo(l.length)];
  return {
    next,
    upTo,
    one,
    some: (n: number, f: () => string) => Array.from({ length: n }, f),
  };
}
const dir = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "continue-fuzz-")),
);
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const WORDS = [
  "return a;",
  "const b = 1;",
  "}",
  "",
  "  if (x) {",
  "  foo(b);",
  "// ünï ⏎",
  "\tdone();",
  "a",
  "b",
];

describe("patches", () => {
  /** A file, some of its lines changed, and the patch that says so. */
  function made(seed: number) {
    const d = dice(seed);
    const end = d.one(["\n", "\r\n"]);
    // each line is there once, so that there is one right place for every hunk
    const before = d
      .some(20 + d.upTo(60), () => "")
      .map((_, i) => `${d.one(WORDS)} //${i}`);
    const after: string[] = [];
    const patch: string[] = ["*** Begin Patch", "*** Update File: a.ts"];
    let i = 0;
    while (i < before.length) {
      if (d.next() > 0.12 || i + 6 > before.length) {
        after.push(before[i++]);
        continue;
      }
      const top = before.slice(Math.max(0, i - 3), i);
      const gone = d.upTo(3);
      const fresh = d.some(
        d.upTo(3) + (gone === 0 ? 1 : 0),
        () => `new ${d.upTo(1e9)}`,
      );
      const below = before.slice(i + gone, i + gone + 3);
      patch.push(
        "@@",
        ...top.map((l) => ` ${l}`),
        ...before.slice(i, i + gone).map((l) => `-${l}`),
        ...fresh.map((l) => `+${l}`),
        ...below.map((l) => ` ${l}`),
      );
      after.push(...fresh, ...below);
      i += gone + 3;
    }
    patch.push("*** End Patch");
    return {
      d,
      before: before.join(end) + end,
      after: after.join(end) + end,
      patch,
    };
  }

  it("a right patch gives exactly the file it means, with the line ends the file has", () => {
    let hunks = 0;
    for (let seed = 1; seed <= 400 * TIMES; seed++) {
      const { before, after, patch } = made(seed);
      if (patch.length === 3) continue;
      const [file] = parsePatch(patch.join("\n"));
      if (file.kind !== "update") throw new Error(`${seed}: ${file.kind}`);
      hunks += file.hunks.length;
      expect(
        planUpdate(before, file.hunks, "a.ts").content,
        `case ${seed}`,
      ).toBe(after);
    }
    expect(hunks).toBeGreaterThan(500);
  });

  it("a damaged patch is refused in words, or changes no line it does not name", () => {
    let refused = 0;
    for (let seed = 1; seed <= 400 * TIMES; seed++) {
      const { d, before, patch } = made(seed);
      const bad = [...patch];
      for (let n = 0; n <= d.upTo(3); n++) {
        const at = d.upTo(bad.length);
        d.one([
          () => bad.splice(at, 1),
          () =>
            bad.splice(
              at,
              0,
              d.one([
                "@@",
                "garbage",
                "+",
                "-",
                " ",
                "*** End Patch",
                "```",
                "*** Update File: b.ts",
              ]),
            ),
          () => (bad[at] = (bad[at] ?? "").slice(1)),
          () => (bad[at] = `${bad[at]} x`),
        ])();
      }
      try {
        for (const f of parsePatch(bad.join("\n"), "a.ts")) {
          if (f.kind !== "update") continue;
          const { content } = planUpdate(before, f.hunks, "a.ts");
          const gone = new Set(
            f.hunks.flatMap((h) =>
              h.lines.filter((l) => l.t === "-").map((l) => l.s.trim()),
            ),
          );
          const left = new Set(content.split(/\r?\n/).map((l) => l.trim()));
          for (const l of before.split(/\r?\n/))
            if (!left.has(l.trim()))
              expect(gone.has(l.trim()), `case ${seed}: "${l}" is gone`).toBe(
                true,
              );
        }
      } catch (e) {
        if (!(e instanceof PatchError))
          throw new Error(`case ${seed}: ${(e as Error).stack}`);
        expect(e.message.length).toBeGreaterThan(10);
        refused++;
      }
    }
    expect(refused).toBeGreaterThan(20);
  });
});

describe("arguments of a call", () => {
  it("what a model wrote as JSON comes out as it went in; what it broke off is an error or a part of it", () => {
    for (let seed = 1; seed <= 500 * TIMES; seed++) {
      const d = dice(seed);
      const text = () =>
        d
          .some(d.upTo(12), () =>
            d.one([
              '"',
              "\\",
              "\n",
              "{",
              "}",
              "ю",
              "🎉",
              "a",
              " ",
              "\t",
              "</x>",
              "'",
            ]),
          )
          .join("");
      const args = Object.fromEntries(
        d
          .some(1 + d.upTo(4), text)
          .map((v, i) => [
            `k${i}`,
            d.one<unknown>([v, d.upTo(99), [v], { v }, true, null]),
          ]),
      );
      const json = JSON.stringify(args);
      const call = (a: string) => ({
        id: "x",
        type: "function" as const,
        function: { name: "read_file", arguments: a },
      });
      expect(parseToolCallArgs(call(json)), `case ${seed}`).toEqual(args);
      let r: any;
      try {
        r = parseToolCallArgs(call(json.slice(0, d.upTo(json.length))));
      } catch (e) {
        expect((e as Error).name, `case ${seed}`).not.toMatch(
          /TypeError|RangeError/,
        );
        continue;
      }
      // never a name that was not there
      for (const k of Object.keys(r ?? {}))
        expect(Object.keys(args), `case ${seed}`).toContain(k);
    }
  });
});

describe("names and text of a database", () => {
  it("any name can be a table and a column, and is found again by it", async () => {
    const d = dice(3);
    const names = [
      ...new Set(
        d.some(40 * TIMES, () =>
          d
            .some(1 + d.upTo(8), () =>
              d.one([
                '"',
                "'",
                ";",
                "--",
                " ",
                "select",
                "Ж",
                "]",
                "`",
                "a",
                "/*",
                ".",
                "%",
              ]),
            )
            .join("")
            .trim(),
        ),
      ),
    ].filter((n) => n && !/^sqlite_/i.test(n));
    // SQLite does not tell large letters from small ones
    const tables = names.filter(
      (n, i) =>
        names.findIndex((m) => m.toLowerCase() === n.toLowerCase()) === i,
    );
    const file = path.join(dir, "names.db");
    await runSql(
      file,
      tables.flatMap((n, i) => [
        `CREATE TABLE ${quoted(n)} (${quoted(n)} INTEGER)`,
        `INSERT INTO ${quoted(n)} VALUES (${i})`,
      ]),
    );
    const db = connectSqlite(
      { id: "s", name: "s", kind: "sqlite", access: "read", file },
      undefined,
      { concurrent: 1 },
    );
    try {
      expect((await db.tables()).map((t) => t.name).sort()).toEqual(
        [...tables].sort(),
      );
      for (const [i, n] of tables.entries()) {
        expect(
          (await db.table({ name: n }))?.fields.map((c) => c.name),
          n,
        ).toEqual([n]);
        const s = oneStatement(
          `SELECT ${quoted(n)} FROM ${quoted(n)}`,
          "sqlite",
        );
        expect(
          (
            await db.read(s.text, [], {
              limit: 5,
              timeoutMs: 5000,
              maxChars: 5000,
            })
          ).rows,
          n,
        ).toEqual([[i]]);
      }
    } finally {
      await db.close();
    }
  });

  it("one statement stays one, whatever its texts and comments hold", () => {
    const parts = [
      "'a;b'",
      '"x;y"',
      "-- c;d\n",
      "/* e;f */",
      "1",
      " + ",
      "''''",
      "$$g;h$$",
      "[i;j]",
    ];
    for (let seed = 1; seed <= 500 * TIMES; seed++) {
      const d = dice(seed);
      const sql = `SELECT ${d.some(1 + d.upTo(5), () => d.one(parts)).join(" ")}`;
      const db = d.one(["postgres", "sqlite"] as const);
      try {
        oneStatement(sql, db);
      } catch (e) {
        // [i;j] and $$ are texts for one of the two only
        if (!(e instanceof SqlError)) throw e;
        expect(sql).toMatch(/\[i;j\]|\$\$/);
      }
      expect(
        () => oneStatement(`${sql}\n; DROP TABLE x`, db),
        `case ${seed}: ${sql}`,
      ).toThrow(SqlError);
    }
  });
});

describe("data files", () => {
  it("a CSV of any text is read as it was written", async () => {
    const store = DatasetStore.getInstance();
    const ide = worldIde(dir);
    for (let seed = 1; seed <= 25 * TIMES; seed++) {
      const d = dice(seed);
      const cell = () =>
        d
          .some(1 + d.upTo(5), () =>
            d.one(["a", '"', ",", "\n", "é", " x", "'", ";"]),
          )
          .join("");
      const rows = Array.from({ length: 1 + d.upTo(30) }, () => [
        `k${cell()}`,
        cell(),
        `z${cell()}`,
      ]);
      const csv = [["one", "two", "three"], ...rows]
        .map((r) => r.map((c) => `"${c.replace(/"/g, '""')}"`).join(","))
        .join(d.one(["\n", "\r\n"]));
      fs.writeFileSync(path.join(dir, `f${seed}.csv`), csv);
      const set = await store.fromFile(ide, `f${seed}.csv`);
      expect(set.rows, `case ${seed}`).toBe(rows.length);
      const back = await store.select(
        `SELECT * FROM ${set.name} ORDER BY rowid`,
        undefined,
        { limit: 100 },
      );
      expect(back.rows, `case ${seed}`).toEqual(rows);
    }
  }, 30_000);
});

/** A model that repeats itself writes until its limit: that must not stop the editor. */
describe("30,000 characters of the same", () => {
  it.each([
    "x",
    "a.",
    "a/",
    "(",
    "[",
    "--a ",
    "a=",
    "://",
    " ",
    "\n",
    '"',
    "`",
    "1",
    "a-",
  ])("%j", (piece) => {
    const text = piece.repeat(30_000 / piece.length);
    for (const f of [
      maskSecrets,
      shellSteps,
      looksLikeLiteralSearch,
      (t: string) => parsePatchQuietly(t),
    ]) {
      const from = performance.now();
      f(text);
      expect(performance.now() - from, f.name).toBeLessThan(1500);
    }
  });
});
function parsePatchQuietly(t: string) {
  try {
    parsePatch(t);
  } catch {
    // what it says about it is tested elsewhere
  }
}
