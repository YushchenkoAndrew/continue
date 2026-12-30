import { describe, expect, it } from "vitest";
import { ContinueError } from "../util/errors";
import { applyInsertLines, applyReplaceLines } from "./lineEdits/lineEdits";
import {
  executeFindAndReplace,
  executeMultiFindAndReplace,
} from "./searchAndReplace/performReplace";

/**
 * Random files and random edits for replace_lines, insert_lines, multi_edit and replace_all. What an
 * edit does not name has to stay as it is to the byte; what is not certain has to be refused.
 * Set EDIT_CASES higher to search for problems. A failure names its seed.
 */
const CASES = Number(process.env.EDIT_CASES ?? 3000);

function random(seed: number) {
  let a = Math.imul(seed, 0x9e3779b1);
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
    pick: <T>(l: readonly T[]) => l[int(l.length)],
  };
}
type Random = ReturnType<typeof random>;

/** Lines that are alike: the same calls, names that differ in case, blanks, tabs and other scripts. */
const LINES = [
  "",
  "  ",
  "}",
  "  }",
  "\t}",
  "  return value;",
  "\treturn value;",
  "    return value;",
  "  return Value;",
  "  return value ;",
  "function load(id) {",
  "function Load(id) {",
  "function load(ID) {",
  "  const row = load(id);",
  "  const row = load( id );",
  "  const row  = load(id);",
  '  log("a  b");',
  '  log("a b");',
  "  // Привіт, світе 🙂",
  "  const имя = 'İstanbul';",
  "  items.push($1, `$&`);",
  "1| not a number",
  "  load(id); load(id);",
];
function file(r: Random) {
  const mixed = r.chance(0.25);
  const crlf = r.chance(0.3);
  const n = r.chance(0.05) ? 0 : 1 + r.int(25);
  const lines = Array.from({ length: n }, () => ({
    text: r.pick(LINES),
    eol: (mixed ? r.chance(0.5) : crlf) ? "\r\n" : "\n",
  }));
  if (n && r.chance(0.3)) lines[n - 1].eol = "";
  // an empty last line without a line break is no line
  if (n && !lines[n - 1].text && !lines[n - 1].eol) lines[n - 1].text = "end";
  return lines;
}
const textOf = (l: { text: string; eol: string }[]) =>
  l.map((x) => x.text + x.eol).join("");
const lf = (s: string) => s.replace(/\r\n/g, "\n");
const each = (test: (r: Random, seed: number) => void) => {
  for (let seed = 1; seed <= CASES; seed++) test(random(seed), seed);
};

describe("edits by line number", () => {
  it("change those lines and nothing else", () => {
    each((r, seed) => {
      const lines = file(r);
      const before = textOf(lines);
      const added = Array.from({ length: r.int(4) }, () => `new ${r.int(99)}`);
      const insert = !lines.length || r.chance(0.4);
      if (insert && !added.length) return;
      const from = insert ? r.int(lines.length + 1) : 1 + r.int(lines.length);
      const to = insert ? from : from + r.int(lines.length - from + 1);
      const head = lines.slice(0, insert ? from : from - 1);
      const tail = lines.slice(to);
      const newText = added.join(r.chance(0.3) ? "\r\n" : "\n");
      const got = insert
        ? applyInsertLines(before, from, newText)
        : applyReplaceLines(before, from, to, newText);
      const why = `seed ${seed} ${insert ? "insert" : "replace"} ${from}-${to} ${JSON.stringify([before, newText])}`;
      // the text
      const want = [...head, ...added.map((text) => ({ text })), ...tail];
      expect(lf(got).split("\n").slice(0, want.length), why).toEqual(
        want.map((l) => l.text),
      );
      // the bytes of the lines around it
      const above = textOf(head);
      // without its last lines, a file that had no line break at the end has none
      const cutEnd = !tail.length && !added.length && !lines.at(-1)?.eol;
      expect(
        got.startsWith(cutEnd ? above.replace(/\r?\n$/, "") : above),
        why,
      ).toBe(true);
      if (tail.length) expect(got.endsWith(textOf(tail)), why).toBe(true);
      // how the file ends
      // (a blank line that has become the last one cannot be told from a line break)
      if (
        got &&
        lines.length &&
        (tail.length || added.length || head.at(-1)?.text)
      )
        expect(got.endsWith("\n"), why).toBe(before.endsWith("\n"));
    });
  });

  it("a range that is not in the file is refused", () => {
    each((r) => {
      const lines = file(r);
      const n = lines.length;
      const [a, b] = r.pick([
        [0, 1],
        [-1, 2],
        [n + 2, n + 3],
        [2, 1],
        [1, n + 2],
        [1.5, 2],
        [NaN, 1],
      ]);
      expect(() => applyReplaceLines(textOf(lines), a, b, "x")).toThrow(
        ContinueError,
      );
    });
  });
});

describe("edits by text", () => {
  it("text that is there once is replaced there; text that is there more often is refused", () => {
    let done = 0;
    each((r, seed) => {
      const lines = file(r);
      if (!lines.length) return;
      const before = textOf(lines);
      const from = r.int(lines.length);
      const count = 1 + r.int(Math.min(4, lines.length - from));
      // as the model has it: with plain line breaks, from the middle of a line or not
      let old = lf(textOf(lines.slice(from, from + count)));
      if (r.chance(0.5)) old = old.replace(/\n$/, "");
      if (r.chance(0.2)) old = old.slice(r.int(3));
      if (!old.trim()) return;
      const next = `new$&${seed}`;
      const all = r.chance(0.2);
      const text = lf(before);
      const times = text.split(old).length - 1;
      const overlapping = (() => {
        let n = 0;
        for (let i = text.indexOf(old); i !== -1; i = text.indexOf(old, i + 1))
          n++;
        return n;
      })();
      const why = `seed ${seed} ${JSON.stringify([before, old, all])}`;
      let got: string;
      try {
        got = executeFindAndReplace(before, old, next, all);
      } catch (e) {
        expect(e, why).toBeInstanceOf(ContinueError);
        // in a file with one kind of line break only this is a reason
        const mixed = /\r\n/.test(before) && /[^\r]\n|^\n/.test(before);
        if (!mixed) expect(overlapping > 1 && !all, `${why}\n${e}`).toBe(true);
        return;
      }
      done++;
      const plain = (t: string) =>
        t
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .join("\n");
      const want = text.split(old).join(next);
      if (/\r\n/.test(before) && /(^|[^\r])\n/.test(before))
        // found line by line, because of its line breaks, it is replaced as whole lines
        expect(
          [want, text.split(old).join(`${next}\n`)].map(plain),
          why,
        ).toContain(plain(got));
      else expect(lf(got), why).toBe(want);
      if (!all) expect(times, why).toBe(1);
    });
    expect(done).toBeGreaterThan(CASES * 0.2);
  });

  it("text that is nearly there: the one place it can mean, or an error, never another place", () => {
    let done = 0;
    let refused = 0;
    each((r, seed) => {
      // one line that is like the others and has its own number
      const lines = file(r).filter((l) => l.text.trim());
      if (lines.length < 3) return;
      const at = r.int(lines.length);
      const mine = `  const row${seed} = load(id, "a b");`;
      lines[at] = { text: mine, eol: "\n" };
      const before = textOf(lines);
      const how = r.int(5);
      const old = [
        mine.trim(),
        mine.replace(/ {2}/, "\t"),
        mine.replace("load(id", "load( id"),
        mine.replace("load", "Load"),
        mine.replace(`${seed}`, `${seed + 1}`),
      ][how];
      const next = `  const other = 1;`;
      const why = `seed ${seed} ${JSON.stringify([before, old])}`;
      let got: string;
      try {
        got = executeFindAndReplace(before, old, next, false);
      } catch (e) {
        expect(e, why).toBeInstanceOf(ContinueError);
        refused++;
        return;
      }
      done++;
      // names and numbers are never read as others
      expect([3, 4], why).not.toContain(how);
      const out = lf(got).split("\n");
      const want = lf(before).split("\n");
      expect(out.length, why).toBe(want.length);
      out.forEach((l, i) => {
        if (i === at) expect(l.trim(), why).toBe(next.trim());
        else expect(l, why).toBe(want[i]);
      });
    });
    expect(done).toBeGreaterThan(0);
    expect(refused).toBeGreaterThan(0);
  });

  it("several edits: all of them or none, and an error says which one", () => {
    const text = "a = 1\nb = 2\nc = 3\n";
    const e = (old_string: string, new_string: string) => ({
      old_string,
      new_string,
    });
    expect(
      executeMultiFindAndReplace(text, [
        e("a = 1", "a = 9"),
        e("c = 3", "c = 7"),
      ]),
    ).toBe("a = 9\nb = 2\nc = 7\n");
    expect(() =>
      executeMultiFindAndReplace(text, [
        e("a = 1", "a = 9"),
        e("d = 4", "d = 5"),
      ]),
    ).toThrow(/Nothing was changed\.\nEdit 2 of 2/);
    // the second looks for what the first has taken away
    expect(() =>
      executeMultiFindAndReplace(text, [
        e("a = 1\nb = 2", "x"),
        e("b = 2", "b = 3"),
      ]),
    ).toThrow(/an edit before it in this call changed/);
  });

  it("another case is another name", () => {
    expect(() =>
      executeFindAndReplace(
        "const getuser = 1;\n",
        "const getUser = 1;",
        "const getUser = 2;",
        false,
      ),
    ).toThrow(/other upper and lower case.*\n1\| const getuser = 1;/s);
  });
});
