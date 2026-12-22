/*
  Incremental block segmentation for streamed Markdown.

  While a response streams, the whole message used to be re-parsed, re-highlighted and re-rendered
  on every update, so a stream cost O(n^2). This module splits the message into top-level blocks.
  Blocks that are followed by another block are "committed": they are rendered once and never touched
  again. Only the last block (the "tail") changes between updates.

  Why a parser instead of splitting on blank lines: a list with blank lines between items, an
  indented continuation, a fenced block containing blank lines, a blockquote and a setext heading are
  all single top-level nodes. Their boundaries are only reliable if they come from the parser, so
  `mdast-util-from-markdown` (CommonMark, the parser behind remark) is run on the tail only.

  Constructs whose meaning depends on text far away from where they are written cannot be split
  safely, so the segmenter refuses them and reports "not incremental". The caller then renders the
  whole message in one piece, exactly as before:
    - link reference definitions ("[id]: url"): a link above the definition changes meaning
    - raw HTML lines: HTML blocks may contain blank lines and are dropped by the renderer
    - "$$": math blocks may contain blank lines and have their own source rewriting
    - indented code, and empty list items ("-" on its own line): the parser reads the text after
      them differently depending on context, so the text after cannot be parsed on its own
  These are looked for outside fenced code only, so code samples never disable incremental rendering.

  Committed text is verified on every update (`startsWith`), so if the source is rewritten under us
  (for example by the nested-markdown patch) everything is rebuilt instead of served stale.
*/
import { fromMarkdown } from "mdast-util-from-markdown";

export interface MarkdownBlock {
  /** Offset of the block in the message. Stable while the block grows, so it doubles as a React key. */
  start: number;
  /** Text of the block: from its first line up to the first line of the next block. */
  source: string;
  /** Number of code blocks (rendered as <pre>) in all earlier blocks. Keeps `data-codeblockindex` global. */
  codeBlocksBefore: number;
}

export interface Segmentation {
  /** Finished blocks. Same object identity as in the previous update. */
  blocks: MarkdownBlock[];
  /** The block that is still receiving text. Always present. */
  tail: MarkdownBlock;
  /** The tail ends inside an unclosed code fence. Syntax highlighting is pointless until it closes. */
  tailHasOpenFence: boolean;
  /** False when the message was handed back unsplit (see header). */
  incremental: boolean;
}

interface MdNode {
  type: string;
  children?: MdNode[];
  position?: { start: { offset?: number } };
}

interface LineScan {
  unsafe: boolean;
  /** The last line is a bare list marker: probably the first characters of a list item. */
  endsWithBareMarker: boolean;
  /** Offset of the line that opens a still-unclosed fence at column 0, or -1. */
  openFenceAtColumn0: number;
  /** An unclosed fence exists anywhere (any indentation / inside a quote). */
  hasOpenFence: boolean;
}

const PARTIAL_LIST_MARKER = /^ {0,3}\d{1,9}\s*$/;
// A list marker with nothing after it is an empty list item, the one construct whose block
// structure depends on lines before and after it in ways a split cannot reproduce.
const BARE_LIST_MARKER = /^[ \t>]*(?:[-*+]|\d{1,9}[.)])[ \t]*\r?$/;

const UNSAFE_LINE = /^[ \t>]*(?:<[A-Za-z/!?]|\[[^\]\n]+\]:)/;

function fenceRun(line: string, from: number): { char: string; len: number } {
  const char = line[from];
  if (char !== "`" && char !== "~") return { char: "", len: 0 };
  let len = 0;
  while (line[from + len] === char) len++;
  return { char, len };
}

/** One pass over the tail: tracks fences, finds constructs the segmenter cannot split around. */
export function scanLines(text: string): LineScan {
  let fenceChar = "";
  let fenceLen = 0;
  let fenceLineOffset = -1;
  let fenceColumn0 = false;
  let unsafe = false;
  let endsWithBareMarker = false;

  let pos = 0;
  while (pos <= text.length) {
    let nl = text.indexOf("\n", pos);
    if (nl === -1) nl = text.length;
    const line = text.slice(pos, nl);

    // Skip indentation and quote markers to find a possible fence
    let i = 0;
    while (
      i < line.length &&
      (line[i] === " " || line[i] === "\t" || line[i] === ">")
    )
      i++;

    if (fenceChar) {
      const run = fenceRun(line, i);
      if (
        run.char === fenceChar &&
        run.len >= fenceLen &&
        line.slice(i + run.len).trim() === ""
      ) {
        fenceChar = "";
      }
    } else {
      const run = fenceRun(line, i);
      if (
        run.len >= 3 &&
        // an info string with a backtick makes it inline code, not a fence
        !(run.char === "`" && line.indexOf("`", i + run.len) !== -1)
      ) {
        fenceChar = run.char;
        fenceLen = run.len;
        fenceLineOffset = pos;
        fenceColumn0 = i === 0;
      } else if (!unsafe) {
        if (line.includes("$$") || UNSAFE_LINE.test(line)) {
          unsafe = true;
        } else if (BARE_LIST_MARKER.test(line)) {
          // While it is still the last line it is most likely a list item being typed
          if (nl === text.length) endsWithBareMarker = true;
          else unsafe = true;
        }
      }
    }

    if (nl === text.length) break;
    pos = nl + 1;
  }

  return {
    unsafe,
    endsWithBareMarker,
    openFenceAtColumn0: fenceChar && fenceColumn0 ? fenceLineOffset : -1,
    hasOpenFence: !!fenceChar,
  };
}

function countCodeNodes(node: MdNode): number {
  let n = node.type === "code" ? 1 : 0;
  if (node.children) for (const c of node.children) n += countCodeNodes(c);
  return n;
}

function lineStart(text: string, offset: number): number {
  return text.lastIndexOf("\n", offset - 1) + 1;
}

/**
 * Indented code ("    code"). The parser reads some constructs after it differently depending on
 * whether it saw the code (an ordered list not starting at 1 turns into a paragraph), so the text
 * after it cannot be parsed on its own.
 */
function isIndentedCode(text: string, node: MdNode): boolean {
  if (node.type !== "code") return false;
  let i = lineStart(text, node.position!.start.offset!);
  let width = 0;
  for (; i < text.length; i++) {
    if (text[i] === " ") width++;
    else if (text[i] === "\t") width += 4;
    else break;
  }
  return width >= 4;
}

export class MarkdownSegmenter {
  private blocks: MarkdownBlock[] = [];
  /** Offset where the tail starts (= end of the committed text). */
  private end = 0;
  private codeBlocks = 0;
  private committedText = "";
  private disabled = false;

  reset() {
    this.blocks = [];
    this.end = 0;
    this.codeBlocks = 0;
    this.committedText = "";
    this.disabled = false;
  }

  private whole(text: string): Segmentation {
    return {
      blocks: [],
      tail: { start: 0, source: text, codeBlocksBefore: 0 },
      tailHasOpenFence: false,
      incremental: false,
    };
  }

  update(text: string): Segmentation {
    if (!text.startsWith(this.committedText)) this.reset();
    if (this.disabled) return this.whole(text);

    const tailText = text.slice(this.end);
    const scan = scanLines(tailText);
    if (scan.unsafe) {
      this.reset();
      this.disabled = true;
      return this.whole(text);
    }

    // An unclosed fence at column 0 runs to the end of the message and starts a new top-level node,
    // so everything before it can be parsed without looking at the (possibly huge) code.
    const fenceAt = scan.openFenceAtColumn0;
    const parseText = fenceAt >= 0 ? tailText.slice(0, fenceAt) : tailText;

    let nodes: MdNode[];
    try {
      nodes = parseText.trim()
        ? (fromMarkdown(parseText).children as MdNode[])
        : [];
    } catch {
      this.reset();
      this.disabled = true;
      return this.whole(text);
    }

    if (nodes.some((n) => isIndentedCode(parseText, n))) {
      this.reset();
      this.disabled = true;
      return this.whole(text);
    }

    // Nodes before the last one are final. When the fence is the tail, every parsed node is final.
    let finalCount = fenceAt >= 0 ? nodes.length : nodes.length - 1;

    // One exception: a number on its own line ("3") is a paragraph until the "." arrives, which
    // turns it into the next item of the list above it. Wait for the next token before committing.
    if (scan.endsWithBareMarker) finalCount = 0;
    if (finalCount > 0 && fenceAt < 0) {
      const lastStart = lineStart(
        parseText,
        nodes[finalCount].position!.start.offset!,
      );
      if (PARTIAL_LIST_MARKER.test(parseText.slice(lastStart))) finalCount = 0;
    }
    if (finalCount > 0) {
      const starts: number[] = [0];
      for (let i = 1; i < finalCount; i++) {
        starts.push(lineStart(parseText, nodes[i].position!.start.offset!));
      }
      const tailStart =
        fenceAt >= 0
          ? fenceAt
          : lineStart(parseText, nodes[finalCount].position!.start.offset!);
      starts.push(tailStart);

      for (let i = 0; i < finalCount; i++) {
        this.blocks.push({
          start: this.end + starts[i],
          source: tailText.slice(starts[i], starts[i + 1]),
          codeBlocksBefore: this.codeBlocks,
        });
        this.codeBlocks += countCodeNodes(nodes[i]);
      }
      this.end += tailStart;
      this.committedText = text.slice(0, this.end);
    }

    return {
      blocks: this.blocks.slice(),
      tail: {
        start: this.end,
        source: text.slice(this.end),
        codeBlocksBefore: this.codeBlocks,
      },
      tailHasOpenFence: scan.hasOpenFence,
      incremental: true,
    };
  }
}
