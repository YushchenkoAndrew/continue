import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { ContinueError } from "../../util/errors";
import { executeFindAndReplace } from "../searchAndReplace/performReplace";
import {
  AlreadyApplied,
  parsePatch,
  PatchError,
  planUpdate,
} from "./applyPatch";

/**
 * Random changes of real source files, written down in the ways models write them. The result has
 * to be the change, or an error. What must never happen is a third thing: another change.
 */

/** Set higher to search for problems: PATCH_CASES=20000 npx vitest run edit/applyPatch */
const CASES = Number(process.env.PATCH_CASES ?? 1000);

function random(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return {
    int,
    chance: (p: number) => next() < p,
    pick: <T>(l: T[]) => l[int(l.length)],
  };
}
type Random = ReturnType<typeof random>;

const sources = [
  "edit/searchAndReplace",
  "edit/applyPatch",
  "tools/definitions",
  "util",
]
  .flatMap((d) => {
    const dir = join(__dirname, "../..", d);
    return readdirSync(dir)
      .filter((f) => /^[^.]+\.ts$/.test(f))
      .map((f) => readFileSync(join(dir, f), "utf8"));
  })
  .filter((s) => s.split("\n").length > 20);

interface Edit {
  at: number;
  remove: number;
  add: string[];
}

function edits(r: Random, lines: string[]): Edit[] {
  const count = 1 + r.int(3);
  const spots = Array.from({ length: count }, () =>
    r.int(lines.length - 6),
  ).sort((a, b) => a - b);
  const out: Edit[] = [];
  let free = 0;
  spots.forEach((at, n) => {
    if (at < free) return;
    const remove = r.int(4);
    const pad = (lines[at].match(/^\s*/) ?? [""])[0];
    const add = Array.from(
      { length: remove === 0 ? 1 + r.int(3) : r.int(4) },
      (_, i) =>
        i > 0 && r.chance(0.1)
          ? ""
          : `${pad}${r.chance(0.3) ? "  " : ""}added${n}_${i}(${r.int(999)});`,
    );
    if (add.length === 0 && remove === 0) return;
    out.push({ at, remove, add });
    free = at + remove + 7;
  });
  return out;
}

const applied = (lines: string[], list: Edit[]) => {
  const out = [...lines];
  for (const e of [...list].reverse()) out.splice(e.at, e.remove, ...e.add);
  return out.join("\n");
};

/** One hunk as lines with markers, and what a model may do to it. */
function hunkText(r: Random, lines: string[], e: Edit): string[] {
  const above = Math.min(e.at, r.int(4));
  const below = Math.min(lines.length - 1 - e.at - e.remove, r.int(4));
  let body = [
    ...lines.slice(e.at - above, e.at).map((l) => [" ", l]),
    ...lines.slice(e.at, e.at + e.remove).map((l) => ["-", l]),
    ...e.add.map((l) => ["+", l]),
    ...lines
      .slice(e.at + e.remove, e.at + e.remove + Math.max(0, below))
      .map((l) => [" ", l]),
  ];
  const how = r.int(9);
  const old = (b: string[][]) =>
    b
      .filter(([m]) => m !== "+")
      .map(([, l]) => l)
      .join("\n");
  if (how === 0) {
    // less indentation for all of it
    const pads = body
      .filter(([, l]) => l.trim())
      .map(([, l]) => l.match(/^ */)![0].length);
    const n = pads.length ? Math.min(...pads) : 0;
    const less = body.map(([m, l]) => [m, l.slice(n)]);
    // unless that is exactly the text of another place
    // and one space less cannot be told from a lost marker
    if (n > 1 && !lines.join("\n").includes(old(less))) body = less;
  }
  if (how === 1) body = body.map(([m, l]) => [m === " " ? "" : m, l]); // the space is lost
  if (how === 2) {
    let no = e.at - above;
    body = body.map(([m, l]) => [m, m === "+" ? l : `${++no}| ${l}`]);
  }
  if (how === 3 && /^  /m.test(old(body)))
    body = body.map(([m, l]) => [
      m,
      l.trimEnd().replace(/^( {2})+/, (s) => "\t".repeat(s.length / 2)),
    ]);
  if (how === 4)
    body = body.map(([m, l]) => [m, m === "+" ? l : l.replace(/"/g, "'")]);
  if (how === 5) body = body.filter(([m, l]) => m !== " " || l.trim()); // blank lines forgotten
  const out = body.map(([m, l]) => m + l);
  return r.chance(0.2) ? [...out, ""] : out;
}

function patchText(r: Random, lines: string[], list: Edit[]): string {
  const style = r.int(4);
  const unified = style === 3;
  const hunks = list.flatMap((e) => {
    const anchor = lines
      .slice(0, e.at)
      .reverse()
      .find((l) => /^[a-z]/i.test(l));
    const head = unified
      ? `@@ -${Math.max(1, e.at + r.int(9) - 4)},${e.remove} +${e.at},${e.add.length} @@`
      : anchor && r.chance(0.5)
        ? `@@ ${anchor}`
        : "@@";
    return [head, ...hunkText(r, lines, e)];
  });
  const body = hunks.join("\n");
  if (unified) return `--- a/f.ts\n+++ b/f.ts\n${body}\n`;
  if (style === 0)
    return `*** Begin Patch\n*** Update File: f.ts\n${body}\n*** End Patch`;
  if (style === 1) return `*** Update File: f.ts\n${body}\n*** End Patch`;
  return `\`\`\`\n*** Begin Patch\n*** Update File: f.ts\n${body}\n\`\`\``;
}

describe("random changes in the ways models write them", () => {
  it("apply_patch makes exactly the change or says what is wrong", () => {
    let done = 0;
    const errors: string[] = [];
    for (let seed = 1; seed <= CASES; seed++) {
      const r = random(seed);
      const source = r.pick(sources);
      const lines = source.split("\n");
      const list = edits(r, lines);
      if (list.length === 0) continue;
      const patch = patchText(r, lines, list);
      try {
        const [f] = parsePatch(patch);
        if (f.kind !== "update") throw new Error("not an update");
        const got = planUpdate(source, f.hunks, f.path).content;
        const want = applied(lines, list);
        // a blank line the patch forgot can end up above or below what was added, and a tab that
        // no quoted line explains stays a tab
        const solid = (t: string) =>
          t
            .split("\n")
            .filter((l) => l.trim())
            .map((l) => l.replace(/\t/g, "  "))
            .join("\n");
        if (got !== want && solid(got) !== solid(want)) {
          expect.soft(got, `seed ${seed}\n${patch}`).toBe(want);
          return;
        }
        done++;
      } catch (e) {
        expect(e, `seed ${seed}`).toBeInstanceOf(PatchError);
        expect(e, `seed ${seed}\n${patch}`).not.toBeInstanceOf(AlreadyApplied);
        errors.push((e as Error).message.split("\n")[0]);
      }
    }
    if (process.env.PATCH_CASES) {
      const kinds = new Map<string, number>();
      for (const m of errors) {
        const k = m
          .replace(/^.*?: /, "")
          .replace(/\d+/g, "N")
          .slice(0, 60);
        kinds.set(k, (kinds.get(k) ?? 0) + 1);
      }
      console.log(done, [...kinds]);
    }
    expect(done / (done + errors.length)).toBeGreaterThan(0.8);
  });

  it("replacing text makes exactly the change or says what is wrong", () => {
    let done = 0;
    let all = 0;
    for (let seed = 1; seed <= CASES; seed++) {
      const r = random(seed * 7919);
      const crlf = r.chance(0.2);
      const source = crlf
        ? r.pick(sources).replace(/\n/g, "\r\n")
        : r.pick(sources);
      const lines = source.split(/\r?\n/);
      const [e] = edits(r, lines);
      if (!e || e.remove === 0) continue;
      const above = Math.min(e.at, 1 + r.int(3));
      const quoted = [...lines.slice(e.at - above, e.at + e.remove)];
      let next = [...lines.slice(e.at - above, e.at), ...e.add];
      let old = quoted;
      const how = r.int(6);
      if (how === 0) {
        const pads = [...old, ...next]
          .filter((l) => l.trim())
          .map((l) => l.match(/^ */)![0].length);
        const n = pads.length ? Math.min(...pads) : 0;
        if (n < 2) continue; // see above
        old = old.map((l) => l.slice(n));
        next = next.map((l) => l.slice(n));
      }
      if (how === 1) old = old.map((l) => `${l}  `);
      if (how === 2) {
        old = old.map((l, i) => `${e.at - above + i + 1}| ${l}`);
        next = next.map((l, i) => `${e.at - above + i + 1}| ${l}`);
      }
      const end = how === 3 ? "\n" : "";
      if (!old.join("").trim() || !next.join("").trim()) continue;
      // with less indentation it can be exactly the text of another place
      if (how === 0 && lines.join("\n").includes(old.join("\n"))) continue;
      all++;
      try {
        const got = executeFindAndReplace(
          source,
          old.join("\n") + end,
          next.join("\n") + end,
          false,
        );
        const want = applied(lines, [e]).replace(/\n/g, crlf ? "\r\n" : "\n");
        if (got !== want) {
          expect
            .soft(
              got,
              `seed ${seed} way ${how}\n${old.join("\n")}\n=====\n${next.join("\n")}`,
            )
            .toBe(want);
          return;
        }
        done++;
      } catch (err) {
        expect(err, `seed ${seed}`).toBeInstanceOf(ContinueError);
      }
    }
    if (process.env.PATCH_CASES) console.log(done, all);
    expect(done / all).toBeGreaterThan(0.8);
  });
});
