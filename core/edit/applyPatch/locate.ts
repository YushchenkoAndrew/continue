import type { Hunk, PatchLine } from "./parse";

/**
 * Finds the place of a change in a file by the lines it quotes.
 *
 * Quotes from a model differ from the file in ways that do not matter: indentation, blank lines,
 * typographic quotes, line numbers copied from a read. Ways to read them are tried from strict to
 * loose, and the first one that finds something decides. What is looser than that is never tried,
 * and two places that fit equally well are never chosen between: that is an error with both.
 */

export type Norm = (s: string) => string;

const plain = (s: string) =>
  s
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/[\u00A0\u2000-\u200A\u202F\u3000]/g, " ")
    .replace(/[\u200B\uFEFF]/g, "");

const exact: Norm = (s) => s.trimEnd();
const noIndent: Norm = (s) => s.trim();
const noSpace: Norm = (s) => plain(s).replace(/\s+/g, "");
/** what a formatter changes: the kind of quotes, a comma or semicolon at the end */
const noStyle: Norm = (s) =>
  noSpace(s)
    .replace(/["`]/g, "'")
    .replace(/[,;]+$/, "");

interface Tier {
  norm: Norm;
  blanks: boolean; // blank lines count
}

export const TIERS: Tier[] = [
  { norm: exact, blanks: true },
  { norm: noIndent, blanks: true },
  { norm: exact, blanks: false },
  { norm: noIndent, blanks: false },
  { norm: noSpace, blanks: false },
  { norm: noStyle, blanks: false },
];

/** For every quoted line its index in the file, or -1 for a blank line the file does not have. */
export type Hit = number[];

export const firstOf = (h: Hit) => h.find((x) => x >= 0)!;
export const lastOf = (h: Hit) => [...h].reverse().find((x) => x >= 0)!;

/** A line that says something: not only a brace or a blank. */
export const telling = (s: string) =>
  (s.match(/[\p{L}\p{N}_]/gu)?.length ?? 0) >= 3;

/** A file whose lines are normalized once per way of reading. */
export class Lines {
  private readonly cache = new Map<Norm, string[]>();
  constructor(readonly text: string[]) {}

  as(norm: Norm): string[] {
    let v = this.cache.get(norm);
    if (!v) this.cache.set(norm, (v = this.text.map(norm)));
    return v;
  }

  find(quoted: string[], tier: Tier): Hit[] {
    const file = this.as(tier.norm);
    const want = quoted.map(tier.norm);
    const hits: Hit[] = [];
    if (tier.blanks) {
      for (let s = 0; s + want.length <= file.length; s++) {
        let k = 0;
        while (k < want.length && file[s + k] === want[k]) k++;
        if (k === want.length) hits.push(want.map((_, j) => s + j));
      }
      return hits;
    }
    const at: number[] = [];
    file.forEach((l, i) => l && at.push(i));
    const solid = want.map((w, j) => (w ? j : -1)).filter((j) => j >= 0);
    if (solid.length === 0) return hits;
    for (let s = 0; s + solid.length <= at.length; s++) {
      let k = 0;
      while (k < solid.length && file[at[s + k]] === want[solid[k]]) k++;
      if (k < solid.length) continue;
      const hit: Hit = want.map(() => -1);
      solid.forEach((j, n) => (hit[j] = at[s + n]));
      // a quoted blank line that the file has at the same spot
      for (let j = 1; j < hit.length; j++) {
        const next = hit[j - 1] + 1;
        if (hit[j] === -1 && hit[j - 1] >= 0 && next < file.length) {
          if (!file[next] && !hit.includes(next)) hit[j] = next;
        }
      }
      hits.push(hit);
    }
    return hits;
  }
}

/** The first way of reading the quote that finds it, with all places it finds. */
export function findQuoted(
  file: Lines,
  quoted: string[],
): { hits: Hit[]; tier: number } | undefined {
  for (let tier = 0; tier < TIERS.length; tier++) {
    const hits = file.find(quoted, TIERS[tier]);
    if (hits.length) return { hits, tier };
  }
  return undefined;
}

// ------------------------------------------------------------------ ways to read a hunk

const NUMBERED = /^\s*\d+\|(?: |$)/;

const UNESCAPES: ((s: string) => string)[] = [
  (s) => s.replace(/\\(["'`$\\])/g, "$1"),
  (s) =>
    s
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#0?39;|&apos;/g, "'")
      .replace(/&amp;/g, "&"),
];

/** Line numbers copied from a numbered read, if every line of the old text has one. */
export function withoutNumbers(lines: PatchLine[]): PatchLine[] | undefined {
  const old = lines.filter((l) => l.t !== "+" && l.s.trim());
  const strip = (l: PatchLine) => ({ ...l, s: l.s.replace(NUMBERED, "") });
  if (old.length === 0 || !old.every((l) => NUMBERED.test(l.s))) {
    return undefined;
  }
  return lines.map(strip);
}

function trimBareEdges(lines: PatchLine[]): PatchLine[] {
  const empty = (l: PatchLine | undefined) => !!l?.bare && !l.s;
  let a = 0;
  let b = lines.length;
  while (a < b && empty(lines[a])) a++;
  while (b > a && empty(lines[b - 1])) b--;
  return lines.slice(a, b);
}

/** Lines without a marker that stand between added lines: added as well. */
function bareAsAdded(lines: PatchLine[]): PatchLine[] {
  return lines.map((l, i) => {
    if (!l.bare) return l;
    let a = i - 1;
    let b = i + 1;
    while (lines[a]?.bare) a--;
    while (lines[b]?.bare) b++;
    return lines[a]?.t === "+" && lines[b]?.t === "+"
      ? { t: "+" as const, s: l.s }
      : l;
  });
}

/** What the hunk can mean, the most literal reading first. */
export function readings(lines: PatchLine[]): PatchLine[][] {
  // a blank line at the edge is where the patch goes on, it says nothing about the place
  const base = [trimBareEdges(lines)];
  base.push(bareAsAdded(base[0]));
  const all = [
    ...base,
    ...base.map(withoutNumbers).filter((x): x is PatchLine[] => !!x),
  ];
  for (const un of UNESCAPES) {
    all.push(...base.map((b) => b.map((l) => ({ ...l, s: un(l.s) }))));
  }
  const seen = new Set<string>();
  return all.filter((r) => {
    const key = r.map((l) => l.t + l.s).join("\n");
    if (seen.has(key) || !r.some((l) => l.t !== "+" && l.s.trim()))
      return false;
    seen.add(key);
    return true;
  });
}

const ELLIPSIS =
  /^\s*(?:\/\/|#|--|\/\*|<!--|\{\/\*|;)?\s*(?:\.{3}|…)\s*(?:$|\*\/|-->|(?:.*\b(?:existing|rest|unchanged|remaining|other|same|more|omitted|previous|code|lines?)\b))/i;

/** "// ... existing code ..." between the lines: the parts before and after are separate places. */
export function splitAtEllipsis(hunk: Hunk, file: Lines): Hunk[] {
  const isGap = (l: PatchLine) =>
    l.t === " " &&
    ELLIPSIS.test(l.s) &&
    !file.as(noIndent).includes(l.s.trim());
  if (!hunk.lines.some(isGap)) return [hunk];
  const parts: PatchLine[][] = [[]];
  for (const l of hunk.lines) {
    if (isGap(l)) parts.push([]);
    else parts[parts.length - 1].push(l);
  }
  const out: Hunk[] = [];
  let anchors = hunk.anchors;
  parts.forEach((lines, i) => {
    if (lines.some((l) => l.t !== " ")) {
      out.push({
        anchors,
        lines,
        ...(i === 0 && hunk.line !== undefined ? { line: hunk.line } : {}),
        ...(i === parts.length - 1 && hunk.atEnd ? { atEnd: true } : {}),
      });
    }
    // what follows the gap is below this
    const above = lines.filter((l) => l.t !== "+" && telling(l.s)).pop();
    if (above) anchors = [...hunk.anchors, above.s.trim()];
  });
  return out.length ? out : [hunk];
}

/**
 * Unchanged lines at the outer edges can be quoted wrongly while the change itself is not. They
 * are given up one by one (two at most on each side), never the line next to the change.
 */
export function withoutEdges(lines: PatchLine[]): PatchLine[][] {
  const first = lines.findIndex((l) => l.t !== " ");
  const last =
    lines.length - 1 - [...lines].reverse().findIndex((l) => l.t !== " ");
  const out: PatchLine[][] = [];
  const top = Math.min(2, Math.max(0, first - 1));
  const bottom = Math.min(2, Math.max(0, lines.length - 1 - last - 1));
  for (let n = 1; n <= top + bottom; n++) {
    for (let a = 0; a <= Math.min(n, top); a++) {
      const b = n - a;
      if (b > bottom) continue;
      const rest = lines.slice(a, lines.length - b);
      if (rest.some((l) => l.t !== "+" && telling(l.s))) out.push(rest);
    }
  }
  return out;
}

// ------------------------------------------------------------------ which of several places

const indentOf = (s: string) => s.match(/^\s*/)![0].length;

/** Last line of the block that begins at `at`, by indentation. */
export function blockEnd(text: string[], at: number): number {
  const base = indentOf(text[at]);
  let last = at;
  for (let i = at + 1; i < text.length; i++) {
    const l = text[i];
    if (!l.trim()) continue;
    if (indentOf(l) > base) {
      last = i;
      continue;
    }
    if (/^\s*[)\]}>]/.test(l) || /^\s*(?:end\b|\{\s*$)/.test(l)) {
      // ") {" and "): string {" go on, "}" and "});" end it
      if (/(?:[{(:[]|=>)\s*$/.test(l)) {
        last = i;
        continue;
      }
      return i;
    }
    return last;
  }
  return last;
}

/** Where the anchors say to look: ranges of the file, or undefined when they are not in it. */
export function anchorRanges(
  file: Lines,
  anchors: string[],
): [number, number][] | undefined {
  let ranges: [number, number][] = [[0, file.text.length - 1]];
  let known = false;
  for (const a of anchors) {
    const next: [number, number][] = [];
    const ways: ((i: number) => boolean)[] = [
      (i) => file.as(noIndent)[i] === a.trim(),
      (i) => file.text[i].includes(a.trim()),
      (i) => file.as(noSpace)[i].includes(noSpace(a)),
    ];
    for (const way of ways) {
      for (const [from, to] of ranges) {
        for (let i = from; i <= to; i++) {
          if (way(i)) next.push([i, blockEnd(file.text, i)]);
        }
      }
      if (next.length) break;
    }
    if (next.length) {
      ranges = next;
      known = true;
    }
  }
  return known ? ranges : undefined;
}

// ------------------------------------------------------------------ indentation

const wsOf = (s: string) => s.match(/^[ \t]*/)![0];

/**
 * Puts added lines at the indentation of the file when the quoted lines had another one. `pairs`
 * are quoted lines with the lines of the file they were found at.
 */
export function indenter(
  pairs: { t: PatchLine["t"]; quoted: string; actual: string; at: number }[],
  added: string[],
): (text: string, at: number) => string {
  const refs = pairs
    .filter((p) => p.quoted.trim() && p.actual.trim())
    .map((p) => ({ ...p, q: wsOf(p.quoted), f: wsOf(p.actual) }));
  const removed = refs.filter((r) => r.t === "-");
  // unchanged lines written without their leading space are one short; that says nothing about
  // the added lines, whose marker is there
  // (unless they are lines of the same comment, written one short as well)
  const own = (s: string) =>
    /^\s*\*/.test(s) && refs.some((r) => r.q === wsOf(s) && r.f !== r.q);
  const markerLost =
    !added.some(own) &&
    refs.some((r) => r.t === " " && r.f === ` ${r.q}`) &&
    refs.every((r) => r.q === r.f || (r.t === " " && r.f === ` ${r.q}`)) &&
    removed.every((r) => r.q === r.f);
  if (markerLost || refs.every((r) => r.q === r.f)) return (text) => text;

  const tabs = refs.some((r) => r.f.includes("\t"));
  const unit = (() => {
    const r = refs.find((x) => /^ +$/.test(x.q) && /^\t+$/.test(x.f));
    if (r) return Math.max(1, Math.round(r.q.length / r.f.length));
    const w = refs.map((x) => x.q.length).filter((n) => n > 0);
    return w.length && w.every((n) => n % 4 === 0) ? 4 : 2;
  })();
  const wide = (() => {
    const r = refs.find((x) => /^\t+$/.test(x.q) && /^ +$/.test(x.f));
    return r ? Math.max(1, Math.round(r.f.length / r.q.length)) : 0;
  })();
  const convert = (extra: string) =>
    tabs && /^ +$/.test(extra)
      ? "\t".repeat(Math.round(extra.length / unit))
      : wide
        ? extra.replace(/\t/g, " ".repeat(wide))
        : extra;

  return (text, at) => {
    if (!text.trim()) return text;
    const p = wsOf(text);
    const near = [...refs].sort(
      (a, b) => Math.abs(a.at - at) - Math.abs(b.at - at),
    );
    const same = near.find((r) => r.q === p);
    const body = text.slice(p.length);
    if (same) return same.f + body;
    const below = near
      .filter((r) => p.startsWith(r.q))
      .sort((a, b) => b.q.length - a.q.length)[0];
    if (below) return below.f + convert(p.slice(below.q.length)) + body;
    const above = near.find((r) => r.q.startsWith(p));
    if (above) {
      const less = convert(above.q.slice(p.length));
      return above.f.endsWith(less)
        ? above.f.slice(0, above.f.length - less.length) + body
        : text;
    }
    return text;
  };
}

// ------------------------------------------------------------------ help when it is not found

const clip = (s: string, n = 160) => (s.length > n ? `${s.slice(0, n)}…` : s);

export function numbered(text: string[], from: number, to: number): string {
  const width = String(to).length;
  return text
    .slice(from - 1, to)
    .map((l, i) => `${String(from + i).padStart(width)}| ${clip(l)}`)
    .join("\n");
}

/** The part of the file that looks most like the quote, as it really is, and what differs. */
export function closest(file: Lines, quoted: string[]): string | undefined {
  const want = quoted.map(noSpace).filter(Boolean);
  if (!want.length) return undefined;
  const text = file.as(noSpace);
  const wanted = new Set(want.filter((w) => w.length > 2));
  const span = quoted.length + 3;
  let best = { score: 0, at: -1 };
  for (let s = 0; s < text.length; s++) {
    if (!wanted.has(text[s])) continue;
    const found = new Set<string>();
    for (let i = s; i < Math.min(text.length, s + span); i++) {
      if (wanted.has(text[i])) found.add(text[i]);
    }
    if (found.size > best.score) best = { score: found.size, at: s };
  }
  if (best.at === -1) {
    // no line is the same: the one that begins the same way
    const key = [...want].sort((a, b) => b.length - a.length)[0].slice(0, 24);
    const at = key.length >= 8 ? text.findIndex((l) => l.includes(key)) : -1;
    if (at === -1) return undefined;
    best = { score: 0, at };
  }
  // the first quoted line that is there is not always the first quoted line
  const lead = best.score
    ? quoted.findIndex((q) => noSpace(q) === text[best.at])
    : 0;
  const from = Math.max(1, best.at + 1 - Math.max(0, lead) - 1);
  const to = Math.min(file.text.length, from + Math.min(quoted.length, 24) + 2);
  const near = new Set(text.slice(from - 1, to));
  const missing = quoted.filter((q) => q.trim() && !near.has(noSpace(q)));
  return [
    `The file has this there (lines ${from}-${to}):`,
    numbered(file.text, from, to),
    ...(missing.length
      ? [
          `Not in the file as you wrote it:`,
          ...missing.slice(0, 4).map((m) => `  ${clip(m.trim(), 120)}`),
        ]
      : []),
  ].join("\n");
}
