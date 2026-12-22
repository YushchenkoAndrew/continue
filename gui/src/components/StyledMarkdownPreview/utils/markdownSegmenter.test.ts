import { fromMarkdown } from "mdast-util-from-markdown";
import { describe, expect, it } from "vitest";
import { MarkdownSegmenter, scanLines } from "./markdownSegmenter";

// Deterministic generator so failures can be reproduced from the seed
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const PIECES: string[] = [
  "A plain paragraph with `inline code`, *emphasis* and a [link](https://example.com/a).\n",
  "# Heading one\n",
  "Setext heading\n==============\n",
  "- one\n- two\n  - nested a\n  - nested b\n- three\n",
  "- loose one\n\n- loose two\n\n- loose three\n",
  "1. first\n2. second\n\n   continued paragraph of second\n3. third\n",
  "> quoted line\n> second quoted line\n",
  "```ts\nconst a = 1;\n\nconst b = 2;\n```\n",
  "~~~python\nprint('x')\n\n\nprint('y')\n~~~\n",
  "    indented code\n\n    still code\n",
  "| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n",
  "---\n",
  "![alt](https://example.com/i.png)\n",
  "- item with code\n\n  ```js\n  let x = 1;\n  ```\n\n- next item\n",
  "```md\n# inner\n\n```js\nlet y;\n```\n\ntext\n```\n",
  "Line one\nline two directly after, lazy continuation\n",
  "1. a\n\n2. b\n\n3. c\n",
  "Text with a partial [link](https://exam",
  "```\nno language\n```\n",
];

function makeDoc(seed: number, pieces = 8): string {
  const r = rng(seed);
  const out: string[] = [];
  for (let i = 0; i < pieces; i++) {
    out.push(PIECES[Math.floor(r() * PIECES.length)]);
  }
  return out.join(r() < 0.3 ? "\n" : "\n\n");
}

function chunks(text: string, seed: number): string[] {
  const r = rng(seed);
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const n = 1 + Math.floor(r() * 24);
    out.push(text.slice(i, i + n));
    i += n;
  }
  return out;
}

function countCode(node: any): number {
  return (
    (node.type === "code" ? 1 : 0) +
    (node.children ?? []).reduce((a: number, c: any) => a + countCode(c), 0)
  );
}

describe("scanLines", () => {
  it("ignores html, definitions and $$ inside fences", () => {
    const text = "```html\n<div>\n\n</div>\n[a]: b\n$$ x\n```\n";
    expect(scanLines(text).unsafe).toBe(false);
  });
  it("flags html, definitions and $$ outside fences", () => {
    expect(scanLines("text\n\n<div>x</div>\n").unsafe).toBe(true);
    expect(scanLines("see [a]\n\n[a]: https://x\n").unsafe).toBe(true);
    expect(scanLines("$$\nx\n$$\n").unsafe).toBe(true);
  });
  it("finds an unclosed column-0 fence and its offset", () => {
    const text = "para\n\n```js\nlet a;\n\nlet b;";
    const scan = scanLines(text);
    expect(scan.openFenceAtColumn0).toBe(text.indexOf("```js"));
    expect(scan.hasOpenFence).toBe(true);
  });
  it("does not treat a closed or inline-code fence as open", () => {
    expect(scanLines("```js\nx\n```\n").hasOpenFence).toBe(false);
    expect(scanLines("```inline``` code\n").hasOpenFence).toBe(false);
  });
  it("requires the closing fence to be at least as long", () => {
    expect(scanLines("````\n```\nx\n").hasOpenFence).toBe(true);
    expect(scanLines("````\n```\nx\n````\n").hasOpenFence).toBe(false);
  });
});

describe("MarkdownSegmenter", () => {
  it("never loses or duplicates text for any chunking", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const doc = makeDoc(seed);
      const seg = new MarkdownSegmenter();
      let text = "";
      for (const c of chunks(doc, seed * 7)) {
        text += c;
        const s = seg.update(text);
        const joined = [...s.blocks, s.tail].map((b) => b.source).join("");
        expect(joined, `seed ${seed}`).toBe(text);
      }
    }
  });

  it("keeps finished blocks identical (same objects) between updates", () => {
    for (let seed = 100; seed < 120; seed++) {
      const doc = makeDoc(seed);
      const seg = new MarkdownSegmenter();
      let text = "";
      let prev: any[] = [];
      for (const c of chunks(doc, seed)) {
        text += c;
        const s = seg.update(text);
        if (s.incremental) {
          prev.forEach((b, i) => expect(s.blocks[i]).toBe(b));
        }
        prev = s.blocks;
      }
    }
  });

  it("gives the same blocks streamed as when segmented in one go", () => {
    for (let seed = 200; seed < 330; seed++) {
      const doc = makeDoc(seed);
      const streamed = new MarkdownSegmenter();
      let text = "";
      let last;
      // every third seed streams one character at a time: every prefix of every line is seen
      const parts = seed % 3 === 0 ? doc.split("") : chunks(doc, seed);
      for (const c of parts) {
        text += c;
        last = streamed.update(text);
      }
      const once = new MarkdownSegmenter().update(doc);
      expect(last!.incremental, `seed ${seed}`).toBe(once.incremental);
      expect(
        [...last!.blocks, last!.tail].map((b) => [b.start, b.source]),
        `seed ${seed}`,
      ).toEqual([...once.blocks, once.tail].map((b) => [b.start, b.source]));
    }
  });

  it("splits only where the parser sees separate top-level nodes", () => {
    for (let seed = 300; seed < 340; seed++) {
      const doc = makeDoc(seed);
      const s = new MarkdownSegmenter().update(doc);
      if (!s.incremental) continue;
      const whole = fromMarkdown(doc).children;
      const parts = [...s.blocks, s.tail].map(
        (b) => fromMarkdown(b.source).children,
      );
      // same number of top-level nodes, same types, same code-block count
      expect(parts.flat().map((n) => n.type)).toEqual(whole.map((n) => n.type));
      let before = 0;
      for (const [i, b] of [...s.blocks, s.tail].entries()) {
        expect(b.codeBlocksBefore, `seed ${seed} block ${i}`).toBe(before);
        before += parts[i].reduce((a, n) => a + countCode(n), 0);
      }
    }
  });

  it("streams character by character to the same blocks as a one-shot split", () => {
    // Every prefix of every line is seen, including "3" before "3." and "-" before "- item"
    const FUZZ = [
      "Para with `code` and *em*.\n",
      "# H\n",
      "Setext\n===\n",
      "Setext2\n---\n",
      "- a\n- b\n  - c\n",
      "- l1\n\n- l2\n\n",
      "1. a\n2. b\n",
      "1. a\n\n2. b\n\n10. c\n",
      "> q\n> r\n",
      "> q\n\n> r\n",
      "```ts\na\n\nb\n```\n",
      "~~~\nx\n~~~\n",
      "| a | b |\n|--|--|\n| 1 | 2 |\n",
      "---\n",
      "***\n",
      "* star\n* star2\n",
      "+ plus\n\n+ plus2\n",
      "2) paren\n3) paren\n",
      "Line\nlazy\n",
      "- a\n\n  cont\n\n- b\n",
      "  - indented list\n  - x\n",
      "1. a\n   ```js\n   x\n\n   y\n   ```\n2. b\n",
      "> - q list\n>\n> - q2\n",
      "- [ ] task\n- [x] done\n",
      "0. zero\n\n1. one\n",
      "a\n-\n",
      "-\n-\n",
      "- \n\n- x\n",
      "    ind\n\n    ind2\n",
      "<div>x</div>\n",
    ];
    let incremental = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const r = rng(seed);
      let doc = "";
      for (let i = 0, n = 2 + Math.floor(r() * 8); i < n; i++) {
        doc += FUZZ[Math.floor(r() * FUZZ.length)] + (r() < 0.5 ? "\n" : "");
      }
      const seg = new MarkdownSegmenter();
      let text = "";
      let last;
      for (const ch of doc) {
        text += ch;
        last = seg.update(text);
      }
      const once = new MarkdownSegmenter().update(doc);
      expect(last!.incremental, `seed ${seed}`).toBe(once.incremental);
      expect(
        [...last!.blocks, last!.tail].map((b) => [
          b.start,
          b.source,
          b.codeBlocksBefore,
        ]),
        `seed ${seed}: ${JSON.stringify(doc)}`,
      ).toEqual(
        [...once.blocks, once.tail].map((b) => [
          b.start,
          b.source,
          b.codeBlocksBefore,
        ]),
      );
      if (once.incremental) incremental++;
    }
    // most documents must actually be split, or the test proves nothing
    expect(incremental).toBeGreaterThan(100);
  });

  it("waits for the next token when a list marker may still be arriving", () => {
    const seg = new MarkdownSegmenter();
    // "3" alone is a paragraph, but "3." makes it the next item of the list above
    let s = seg.update("1. a\n\n2. b\n\n3");
    expect(s.blocks).toEqual([]);
    s = seg.update("1. a\n\n2. b\n\n3. c\n");
    expect(s.blocks).toEqual([]);
    expect(s.tail.source).toBe("1. a\n\n2. b\n\n3. c\n");
    // a lone "-" is the start of an item
    s = seg.update("para\n\n- one\n\n-");
    expect(s.blocks).toEqual([]);
  });

  it("refuses indented code and complete empty list items, and keeps refusing", () => {
    expect(
      new MarkdownSegmenter().update("a\n\n    code\n\n0. x\n").incremental,
    ).toBe(false);
    expect(new MarkdownSegmenter().update("a\n\n-\n\nb\n").incremental).toBe(
      false,
    );
    // indentation inside a list item is fine
    expect(
      new MarkdownSegmenter().update("- a\n\n    nested\n\nb\n\nc\n")
        .incremental,
    ).toBe(true);
  });

  it("keeps a loose list, a list item with code and a blank-line fence in one block", () => {
    const doc =
      "- one\n\n- two\n\n- three\n\nafter\n\n```js\na\n\nb\n```\n\nend\n";
    const s = new MarkdownSegmenter().update(doc);
    expect(s.incremental).toBe(true);
    const sources = [...s.blocks, s.tail].map((b) => b.source);
    expect(sources).toEqual([
      "- one\n\n- two\n\n- three\n\n",
      "after\n\n",
      "```js\na\n\nb\n```\n\n",
      "end\n",
    ]);
  });

  it("does not parse the code of an unclosed fence and marks the tail", () => {
    const code = "x = 1\n\n".repeat(2000);
    const s = new MarkdownSegmenter().update("Intro\n\n```py\n" + code);
    expect(s.incremental).toBe(true);
    expect(s.tailHasOpenFence).toBe(true);
    expect(s.blocks.map((b) => b.source)).toEqual(["Intro\n\n"]);
    expect(s.tail.source.startsWith("```py")).toBe(true);
  });

  it("counts code blocks across blocks, including those inside lists", () => {
    const doc =
      "```a\n1\n```\n\n- item\n\n  ```b\n  2\n  ```\n\nmid\n\n```c\n3\n```\n\nend";
    const s = new MarkdownSegmenter().update(doc);
    expect([...s.blocks, s.tail].map((b) => b.codeBlocksBefore)).toEqual([
      0, 1, 2, 2, 3,
    ]);
  });

  it("falls back to one unsplit block for html, definitions and $$, and stays there", () => {
    const seg = new MarkdownSegmenter();
    expect(seg.update("a\n\nb\n\nc").incremental).toBe(true);
    const bad = seg.update("a\n\nb\n\nc\n\n<div>x</div>\n\nmore");
    expect(bad.incremental).toBe(false);
    expect(bad.blocks).toEqual([]);
    expect(bad.tail.source).toBe("a\n\nb\n\nc\n\n<div>x</div>\n\nmore");
    // once refused, later updates of the same message stay unsplit
    expect(
      seg.update("a\n\nb\n\nc\n\n<div>x</div>\n\nmore\n\nmore").incremental,
    ).toBe(false);
  });

  it("rebuilds when the text is rewritten under it", () => {
    const seg = new MarkdownSegmenter();
    seg.update("one\n\ntwo\n\nthree");
    const s = seg.update("ONE\n\ntwo\n\nthree");
    expect([...s.blocks, s.tail].map((b) => b.source).join("")).toBe(
      "ONE\n\ntwo\n\nthree",
    );
    expect(s.blocks[0].source).toBe("ONE\n\n");
  });

  it("handles empty, blank-only and CRLF input", () => {
    const seg = new MarkdownSegmenter();
    expect(seg.update("").tail.source).toBe("");
    expect(seg.update("\n\n").tail.source).toBe("\n\n");
    const s = new MarkdownSegmenter().update("a\r\n\r\nb\r\n\r\nc");
    expect([...s.blocks, s.tail].map((b) => b.source).join("")).toBe(
      "a\r\n\r\nb\r\n\r\nc",
    );
  });
});
