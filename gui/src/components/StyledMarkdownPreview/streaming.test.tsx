import { act } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderWithProviders } from "../../util/test/render";
import StyledMarkdownPreview from "./index";
import { MarkdownSegmenter } from "./utils/markdownSegmenter";
import { fixDoubleDollarNewLineLatex } from "./utils/fixDoubleDollarLatex";
import { patchNestedMarkdown } from "./utils/patchNestedMarkdown";

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const PIECES: string[] = [
  "A plain paragraph with `inline code`, *emphasis* and a [link](https://example.com/a).\n",
  "## Heading two\n",
  "Setext heading\n--------------\n",
  "- one\n- two\n  - nested a\n  - nested b\n- three\n",
  "- loose one\n\n- loose two\n\n- loose three\n",
  "1. first\n2. second\n\n   continued paragraph\n3. third\n",
  "> quoted line\n> second quoted line\n",
  "```ts\nconst a = 1;\n\nconst b = 2;\n```\n",
  "~~~python\nprint('x')\n\n\nprint('y')\n~~~\n",
  "| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n",
  "---\n",
  "- item with code\n\n  ```js\n  let x = 1;\n  ```\n\n- next item\n",
  "```md\n# inner\n\n```js\nlet y;\n```\n\ntext\n```\n",
  "Text with a partial [link](https://exam",
  "```\nno language\n```\n",
  '```json\n{"a": 1}\n```\n',
];

function makeDoc(seed: number, pieces = 7): string {
  const r = rng(seed);
  const out: string[] = [];
  for (let i = 0; i < pieces; i++) {
    out.push(PIECES[Math.floor(r() * PIECES.length)]);
  }
  return out.join(r() < 0.3 ? "\n" : "\n\n");
}

function chunkEnds(text: string, seed: number, maxStep = 60): number[] {
  const r = rng(seed);
  const ends: number[] = [];
  let i = 0;
  while (i < text.length) {
    i = Math.min(text.length, i + 1 + Math.floor(r() * maxStep));
    ends.push(i);
  }
  return ends;
}

// styled-components class names, useId values and uuids differ per render and carry no content.
// Attribute order depends on the order attributes were first set, which differs when an element was
// first rendered without highlighting; it has no visible effect, so attributes are sorted.
function normalize(container: HTMLElement) {
  const clone = container.cloneNode(true) as HTMLElement;
  clone.querySelectorAll("*").forEach((el) => {
    const attrs = Array.from(el.attributes)
      .map((a) => [a.name, a.value] as const)
      .sort((a, b) => a[0].localeCompare(b[0]));
    attrs.forEach(([name]) => el.removeAttribute(name));
    attrs.forEach(([name, value]) =>
      el.setAttribute(name, name === "class" ? "_" : value),
    );
  });
  return clone.innerHTML
    .replace(/:r[0-9a-z]+:/g, ":rN:")
    .replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
      "ID",
    );
}

async function renderOnce(source: string, inStep: boolean) {
  const { container, unmount } = await renderWithProviders(
    <StyledMarkdownPreview
      source={source}
      itemIndex={0}
      isRenderingInStepContainer={inStep}
    />,
  );
  await act(async () => {});
  const html = normalize(container);
  unmount();
  return html;
}

/** Streams `doc` in random chunks, returns the HTML right before the message is marked finished. */
async function renderStreamed(
  doc: string,
  seed: number,
  inStep: boolean,
  finish = false,
) {
  const el = (source: string, streaming: boolean) => (
    <StyledMarkdownPreview
      source={source}
      streaming={streaming}
      itemIndex={0}
      isRenderingInStepContainer={inStep}
    />
  );
  const { container, rerender, unmount } = await renderWithProviders(
    el("", true),
  );
  for (const end of chunkEnds(doc, seed)) {
    await act(async () => {
      rerender(el(doc.slice(0, end), true));
    });
  }
  await act(async () => {});
  const duringStream = normalize(container);
  let finished = duringStream;
  if (finish) {
    await act(async () => {
      rerender(el(doc, false));
    });
    await act(async () => {});
    finished = normalize(container);
  }
  unmount();
  return { duringStream, finished };
}

function firstDiff(a: string, b: string) {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return `at ${i}:\n--- single pass\n${a.slice(Math.max(0, i - 150), i + 250)}\n--- streamed\n${b.slice(Math.max(0, i - 150), i + 250)}`;
}

const isIncremental = (doc: string) =>
  new MarkdownSegmenter().update(
    fixDoubleDollarNewLineLatex(patchNestedMarkdown(doc)),
  ).incremental;

describe("StyledMarkdownPreview streaming", () => {
  it("streams to exactly the DOM a single-pass render produces", async () => {
    let incremental = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const doc = makeDoc(seed);
      if (isIncremental(doc)) incremental++;
      const canonical = await renderOnce(doc, false);
      const { duringStream } = await renderStreamed(doc, seed * 3, false);
      expect(duringStream, `seed ${seed}\n${doc}`).toBe(canonical);
    }
    // the comparison only means something if most documents were really rendered block by block
    expect(incremental).toBeGreaterThan(30);
  }, 120_000);

  it("keeps code block indices, toolbars and last-block flags identical inside a step", async () => {
    for (let seed = 40; seed <= 46; seed++) {
      const doc = makeDoc(seed, 9);
      const canonical = await renderOnce(doc, true);
      const { duringStream } = await renderStreamed(doc, seed, true);
      if (duringStream !== canonical) {
        throw new Error(`seed ${seed} ${firstDiff(canonical, duringStream)}`);
      }
    }
  }, 120_000);

  it("finishing the stream does not change what is on screen", async () => {
    const doc = makeDoc(77, 9);
    const { duringStream, finished } = await renderStreamed(doc, 5, true, true);
    expect(finished).toBe(duringStream);
  }, 60_000);

  it("falls back to single-pass output for html, definitions and $$", async () => {
    const doc =
      "intro\n\n[ref]: https://example.com\n\nsee [ref] and $$x$$\n\n<div>raw</div>\n\nend\n";
    const canonical = await renderOnce(doc, false);
    const { duringStream } = await renderStreamed(doc, 3, false);
    expect(duringStream).toBe(canonical);
  }, 30_000);

  it("does work proportional to the active block, not to the message", async () => {
    const probe = { parses: 0, ms: 0, maxMs: 0, chars: 0 };
    (globalThis as any).__mdProbe = probe;
    try {
      const paragraph = (i: number) =>
        `Paragraph ${i} ` + "lorem ipsum dolor sit amet ".repeat(8) + "\n\n";
      const doc = Array.from({ length: 40 }, (_, i) => paragraph(i)).join("");
      const el = (source: string) => (
        <StyledMarkdownPreview source={source} streaming itemIndex={0} />
      );
      const { rerender } = await renderWithProviders(el(""));
      probe.parses = probe.chars = 0;
      let updates = 0;
      for (let end = 10; end < doc.length + 10; end += 10) {
        updates++;
        await act(async () => {
          rerender(el(doc.slice(0, end)));
        });
      }
      // Re-processing the whole message on every update would be ~ updates * doc.length / 2
      const wholeMessageEveryTime = (updates * doc.length) / 2;
      expect(probe.chars).toBeLessThan(wholeMessageEveryTime / 10);
      // and every block is processed a bounded number of times
      expect(probe.parses).toBeLessThan(updates + 40 * 3);
    } finally {
      delete (globalThis as any).__mdProbe;
    }
  }, 60_000);

  it("an unclosed fence is shown unhighlighted and gets highlighted when it closes", async () => {
    const el = (source: string) => (
      <StyledMarkdownPreview source={source} streaming itemIndex={0} />
    );
    const { container, rerender } = await renderWithProviders(el(""));
    await act(async () => {
      rerender(el("Intro\n\n```js\nconst a = 1;\n"));
    });
    await act(async () => {});
    expect(container.querySelector("pre code")).not.toBeNull();
    expect(container.querySelector(".hljs-keyword")).toBeNull();
    await act(async () => {
      rerender(el("Intro\n\n```js\nconst a = 1;\n```\n"));
    });
    await act(async () => {});
    expect(container.querySelector(".hljs-keyword")).not.toBeNull();
  }, 30_000);

  it("a message that is replaced by a different one is rendered from scratch", async () => {
    const el = (source: string) => (
      <StyledMarkdownPreview source={source} streaming itemIndex={0} />
    );
    const { container, rerender } = await renderWithProviders(el(""));
    await act(async () => {
      rerender(el("first\n\nsecond\n\nthird"));
    });
    await act(async () => {
      rerender(el("other\n\nmessage"));
    });
    await act(async () => {});
    expect(container.textContent).toBe("other\nmessage");
  }, 30_000);
});
