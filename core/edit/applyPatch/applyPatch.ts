import {
  anchorRanges,
  closest,
  findQuoted,
  firstOf,
  Hit,
  indenter,
  lastOf,
  Lines,
  numbered,
  readings,
  splitAtEllipsis,
  telling,
  TIERS,
  withoutEdges,
} from "./locate";
import { Hunk, PatchError, PatchLine } from "./parse";

export * from "./parse";

/**
 * Applies the hunks of one file (pure, no IDE access).
 *
 * A hunk is found by the lines it quotes. Lines it does not change keep the text of the file, not
 * the text of the patch, so an inexact quote can never change anything but the "-" and "+" lines.
 * All hunks of a file are applied or none.
 */

export interface UpdatePlan {
  content: string;
  ranges: [number, number][]; // 1-based inclusive ranges in the ORIGINAL file
  /** hunks the file already contained, 1-based: they were left out */
  already: number[];
}

export class AlreadyApplied extends PatchError {}

// ------------------------------------------------------------------ text with its line endings

interface Text {
  lines: string[];
  ends: string[]; // "\n", "\r\n" or "" for each line
  bom: string;
}

export function splitText(content: string): Text {
  const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
  const lines: string[] = [];
  const ends: string[] = [];
  const re = /([^\n]*?)(\r?\n|$)/g;
  re.lastIndex = bom.length;
  while (re.lastIndex < content.length) {
    const m = re.exec(content)!;
    lines.push(m[1]);
    ends.push(m[2]);
  }
  return { lines, ends, bom };
}

function usualEnd(t: Text): string {
  const count = (end: string) => t.ends.filter((e) => e === end).length;
  return count("\r\n") > count("\n") ? "\r\n" : "\n";
}

// ------------------------------------------------------------------ one hunk

interface Found {
  hunk: Hunk; // as it was read
  lines: PatchLine[];
  hit: Hit;
  tier: number;
}

type Search =
  | { kind: "found"; found: Found }
  | { kind: "already"; at: number } // line that has the new text
  | { kind: "several"; candidates: Found[] }
  | { kind: "missing"; message: string };

const oldOf = (lines: PatchLine[]) =>
  lines.filter((l) => l.t !== "+").map((l) => l.s);
const newOf = (lines: PatchLine[]) =>
  lines.filter((l) => l.t !== "-").map((l) => l.s);

/** The line that has the result of the hunk already, at this place or anywhere. */
function written(
  file: Lines,
  lines: PatchLine[],
  at?: Hit,
): number | undefined {
  const added = lines.filter((l) => l.t === "+");
  if (!added.some((l) => telling(l.s))) return undefined;
  const next = newOf(lines);
  const found = findQuoted(file, next);
  // looser than indentation and blank lines says too little about text that is to be written
  if (!found || found.tier > 3) return undefined;
  if (!at) return firstOf(found.hits[0]) + 1;
  const quoted = lines.filter((l) => l.t !== "+");
  const keeps = quoted.findIndex((l) => l.t === " ");
  // with every quoted line removed there is nothing left that could stand there "already"
  if (keeps === -1) return undefined;
  const k = lines
    .filter((l) => l.t !== "-")
    .findIndex((l) => l === quoted[keeps]);
  const hit = found.hits.find((h) => h[k] === at[keeps]);
  return hit && firstOf(hit) + 1;
}

/** Found, unless its result is there already: then it must not be written a second time. */
function foundOrWritten(file: Lines, found: Found): Search {
  const at = written(file, found.lines, found.hit);
  return at === undefined ? { kind: "found", found } : { kind: "already", at };
}

function search(file: Lines, hunk: Hunk): Search {
  const { anchors } = hunk;
  const ranges = anchors.length ? anchorRanges(file, anchors) : undefined;
  const all = readings(hunk.lines);

  if (all.length === 0) {
    // only added lines: the text does not say where, except in an empty file or at the end
    const there = written(file, hunk.lines);
    if (there !== undefined) return { kind: "already", at: there };
    if (hunk.atEnd || file.text.every((l) => !l.trim())) {
      const hit: Hit = [];
      return {
        kind: "found",
        found: { hunk, lines: hunk.lines, hit, tier: 0 },
      };
    }
    const near = ranges?.length === 1 ? ranges[0] : undefined;
    return {
      kind: "missing",
      message:
        "it has only added lines, so it does not say where they go. Put the line of the file that comes right before them on top, unchanged, starting with a space." +
        (near
          ? `\nThe place you named (lines ${near[0] + 1}-${near[1] + 1}):\n${
              near[1] - near[0] <= 24
                ? numbered(file.text, near[0] + 1, near[1] + 1)
                : `${numbered(file.text, near[0] + 1, near[0] + 8)}\n...\n${numbered(file.text, near[1] - 6, near[1] + 1)}`
            }`
          : ""),
    };
  }

  const pick = (candidates: Found[]): Search => {
    let left = candidates;
    if (hunk.atEnd) {
      const last = left[left.length - 1];
      const rest = file.text.slice(lastOf(last.hit) + 1);
      if (rest.every((l) => !l.trim())) left = [last];
    }
    if (ranges) {
      const within = (f: Found, a: number, b: number) =>
        lastOf(f.hit) >= a && firstOf(f.hit) <= b;
      const inside = left.filter((f) =>
        ranges.some(([a, b]) => within(f, a, b)),
      );
      const after = left.filter((f) => firstOf(f.hit) >= ranges[0][0]);
      // Where a block ends is judged by indentation. A quote of nothing but braces needs more than
      // that: the brace that closes the block, or no other place below.
      const weak =
        inside.length === 1 &&
        !oldOf(inside[0].lines).some(telling) &&
        !ranges.some(([, b]) => inside[0].hit.includes(b));
      if (inside.length) left = weak ? after : inside;
      else if (after.length) left = after;
      else if (
        left.length > 1 ||
        oldOf(left[0].lines).filter(telling).length < 3
      ) {
        return {
          kind: "missing",
          message: `its lines are in the file at line ${left.map((f) => firstOf(f.hit) + 1).join(", ")}, but not at or below "@@ ${anchors[anchors.length - 1]}". Correct the text behind @@ or leave it out.`,
        };
      }
    }
    // Line numbers from a model are often a few lines off. They decide only between places that are
    // far from each other, and not for a quote that says nothing, like a single brace.
    if (left.length > 1 && hunk.line !== undefined) {
      const off = (f: Found) => Math.abs(firstOf(f.hit) + 1 - hunk.line!);
      const [best, next] = [...left].sort((a, b) => off(a) - off(b));
      if (off(best) <= 3 && off(next) > 12 && oldOf(best.lines).some(telling)) {
        left = [best];
      }
    }
    if (left.length > 1) return { kind: "several", candidates: left };
    return foundOrWritten(file, left[0]);
  };

  for (let tier = 0; tier < TIERS.length; tier++) {
    for (const lines of all) {
      const hits = file.find(oldOf(lines), TIERS[tier]);
      if (hits.length) {
        return pick(hits.map((hit) => ({ hunk, lines, hit, tier })));
      }
    }
  }
  for (const lines of all) {
    const at = written(file, lines);
    if (at !== undefined) return { kind: "already", at };
  }
  for (const lines of all.flatMap(withoutEdges)) {
    for (let tier = 0; tier <= 4; tier++) {
      const hits = file.find(oldOf(lines), TIERS[tier]);
      if (hits.length) {
        return pick(hits.map((hit) => ({ hunk, lines, hit, tier })));
      }
    }
  }
  return {
    kind: "missing",
    message: `the lines it quotes are not in the file.\n${
      closest(file, oldOf(all[0])) ??
      "Nothing in the file looks like them. Read the file before you change it."
    }`,
  };
}

// ------------------------------------------------------------------ all hunks of a file

interface Change {
  removed: Set<number>;
  added: Map<number, string[]>; // before this line of the file
}

function changeOf(file: Lines, f: Found): Change {
  const removed = new Set<number>();
  const added = new Map<number, string[]>();
  if (f.hit.length === 0) {
    const end = file.text.length;
    added.set(
      end,
      f.lines.filter((l) => l.t === "+").map((l) => l.s),
    );
    return { removed, added };
  }
  const pairs: Parameters<typeof indenter>[0] = [];
  let k = 0;
  f.lines.forEach((l, i) => {
    if (l.t === "+") return;
    const at = f.hit[k++];
    if (at >= 0) {
      pairs.push({ t: l.t, quoted: l.s, actual: file.text[at], at: i });
    }
  });
  const fit = indenter(
    pairs,
    f.lines.filter((l) => l.t === "+").map((l) => l.s),
  );
  let pos = firstOf(f.hit);
  k = 0;
  f.lines.forEach((l, i) => {
    if (l.t !== "+") {
      const at = f.hit[k++];
      if (at < 0) return;
      if (l.t === "-") removed.add(at);
      pos = at + 1;
      return;
    }
    added.set(pos, [...(added.get(pos) ?? []), fit(l.s, i)]);
  });
  return { removed, added };
}

/** One hunk removes a line that another one changes or relies on. */
function clash(changes: Change[], found: Found[]): number | undefined {
  for (let a = 0; a < changes.length; a++) {
    for (let b = 0; b < changes.length; b++) {
      if (a === b) continue;
      const hit = found[b].hit.find((x) => changes[a].removed.has(x));
      if (hit !== undefined && hit >= 0) return hit;
    }
  }
  return undefined;
}

interface Line {
  s: string;
  end: string;
  from?: number; // line of the original file
}

function rewrite(lines: Line[], changes: Change[], end: string): Line[] {
  const out: Line[] = [];
  for (let i = 0; i <= lines.length; i++) {
    for (const c of changes) {
      for (const s of c.added.get(i) ?? []) {
        // like the line above it, in a file with both kinds of line endings
        out.push({ s, end: out[out.length - 1]?.end || end });
      }
    }
    if (i < lines.length && !changes.some((c) => c.removed.has(i))) {
      out.push(lines[i]);
    }
  }
  return out;
}

function touched(lines: Line[], c: Change, total: number): [number, number] {
  const at = [
    ...c.removed,
    ...[...c.added.keys()].map((p) => Math.min(p, lines.length - 1)),
  ]
    .map((i) => {
      for (let k = i; k >= 0; k--) {
        if (lines[k]?.from !== undefined) return lines[k].from! + 1;
      }
      return 1;
    })
    .sort((a, b) => a - b);
  const low = at[0] ?? 1;
  return [
    Math.max(1, low),
    Math.max(1, Math.min(at[at.length - 1] ?? low, Math.max(1, total))),
  ];
}

const sameHunk = (a: Hunk, b: Hunk) =>
  JSON.stringify([a.anchors, a.lines]) === JSON.stringify([b.anchors, b.lines]);

export function planUpdate(
  content: string,
  given: Hunk[],
  path: string,
): UpdatePlan {
  const text = splitText(content);
  const end = usualEnd(text);
  let lines: Line[] = text.lines.map((s, i) => ({
    s,
    end: text.ends[i],
    from: i,
  }));
  const file = new Lines(text.lines);

  const hunks: { hunk: Hunk; no: number }[] = [];
  given.forEach((h, i) => {
    if (given.slice(0, i).some((g) => sameHunk(g, h))) return; // sent twice
    for (const hunk of splitAtEllipsis(h, file))
      hunks.push({ hunk, no: i + 1 });
  });
  const label = (no: number) =>
    given.length > 1 ? `${path}, hunk ${no} of ${given.length}` : path;

  const results = hunks.map(({ hunk }) => search(file, hunk));

  // of several places, the one between the hunks before and after it: hunks stand in file order
  results.forEach((r, i) => {
    if (r.kind !== "several") return;
    const placed = (from: Search[], pickOf: (h: Hit) => number) =>
      from.flatMap((x) =>
        x.kind === "found" && x.found.hit.length ? [pickOf(x.found.hit)] : [],
      );
    const above = placed(results.slice(0, i), lastOf);
    const below = placed(results.slice(i + 1), firstOf);
    const low = above.length ? Math.max(...above) : -1;
    const high = below.length ? Math.min(...below) : Infinity;
    if (low >= high || (low === -1 && high === Infinity)) return;
    const left = r.candidates.filter(
      (c) => firstOf(c.hit) >= low && lastOf(c.hit) <= high,
    );
    // a single brace between them is too little to go by
    if (left.length !== 1 || !oldOf(left[0].lines).some(telling)) return;
    results[i] = foundOrWritten(file, left[0]);
  });

  const already = hunks
    .filter((_, i) => results[i].kind === "already")
    .map((h) => h.no);
  const found = results.flatMap((r) => (r.kind === "found" ? [r.found] : []));
  const changes = found.map((f) => changeOf(file, f));
  let ranges: [number, number][] = [];
  const failed = results.some(
    (r) => r.kind === "missing" || r.kind === "several",
  );
  const overlap = clash(changes, found);

  if (!failed && overlap === undefined) {
    ranges = changes.map((c) => touched(lines, c, text.lines.length));
    lines = rewrite(lines, changes, end);
  } else {
    // a later hunk may quote what an earlier one of the same patch writes: one after the other
    // (one that fits several places now is not decided by an earlier one taking the others away)
    const inOrder = results.some((r) => r.kind === "several")
      ? undefined
      : oneAfterTheOther(lines, hunks, end, text.lines.length);
    if (inOrder) {
      lines = inOrder.lines;
      ranges = inOrder.ranges;
    } else if (failed) {
      throw new PatchError(
        results
          .flatMap((r, i) => {
            const at = label(hunks[i].no);
            if (r.kind === "missing") return [`${at}: ${r.message}`];
            if (r.kind !== "several") return [];
            const places = r.candidates.map((c) => firstOf(c.hit) + 1);
            return [
              `${at}: its lines are in the file ${places.length} times, at lines ${places.slice(0, 6).join(", ")}. Quote more lines around the change, up to one that is there only once, or name the function around it behind @@.\n${places
                .slice(0, 3)
                .map((p) =>
                  numbered(
                    text.lines,
                    Math.max(1, p - 2),
                    Math.min(text.lines.length, p + 2),
                  ),
                )
                .join("\n...\n")}`,
            ];
          })
          .join("\n"),
      );
    } else {
      throw new PatchError(
        `${path}: two hunks change the same place, line ${overlap! + 1}. Put them into one hunk.`,
      );
    }
  }

  if (ranges.length === 0) {
    const at = results.flatMap((r) => (r.kind === "already" ? [r.at] : []));
    throw new AlreadyApplied(
      `${path} already has the new text${at.length ? ` (line ${[...new Set(at)].join(", ")})` : ""}: nothing is left to change there.`,
    );
  }

  return {
    content: joinText(text, lines),
    ranges: ranges.sort((a, b) => a[0] - b[0]),
    already: [...new Set(already)],
  };
}

/** The last line keeps its missing line break; one that is no longer last gets one. */
function joinText(text: Text, lines: Line[]): string {
  const end = usualEnd(text);
  const endless = text.ends.length > 0 && !text.ends[text.ends.length - 1];
  const body = lines.map((l, i) =>
    endless && i === lines.length - 1 ? l.s : l.s + (l.end || end),
  );
  return text.bom + body.join("");
}

function oneAfterTheOther(
  start: Line[],
  hunks: { hunk: Hunk }[],
  end: string,
  total: number,
): { lines: Line[]; ranges: [number, number][] } | undefined {
  let lines = start;
  const ranges: [number, number][] = [];
  for (const { hunk } of hunks) {
    const file = new Lines(lines.map((l) => l.s));
    const r = search(file, hunk);
    if (r.kind === "already") continue;
    if (r.kind !== "found") return undefined;
    const c = changeOf(file, r.found);
    ranges.push(touched(lines, c, total));
    lines = rewrite(lines, [c], end);
  }
  return { lines, ranges };
}

export function planAdd(lines: string[]): string {
  return lines.length ? lines.join("\n") + "\n" : "";
}

// ------------------------------------------------------------------ a block of lines for another

/** Lines both texts have, in order, as unchanged ones. */
function diffLines(before: string[], after: string[]): PatchLine[] {
  const n = before.length;
  const m = after.length;
  if (n * m > 250_000) {
    return [
      ...before.map((s) => ({ t: "-" as const, s })),
      ...after.map((s) => ({ t: "+" as const, s })),
    ];
  }
  const same = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      same[i][j] =
        before[i] === after[j]
          ? same[i + 1][j + 1] + 1
          : Math.max(same[i + 1][j], same[i][j + 1]);
    }
  }
  const out: PatchLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && before[i] === after[j]) {
      out.push({ t: " ", s: before[i] });
      i++;
      j++;
    } else if (i < n && (j === m || same[i + 1][j] >= same[i][j + 1])) {
      out.push({ t: "-", s: before[i++] });
    } else out.push({ t: "+", s: after[j++] });
  }
  return out;
}

export type BlockResult =
  | { kind: "done"; content: string }
  | { kind: "several"; lines: number[] }
  | { kind: "missing" };

/**
 * Replaces whole lines quoted inexactly (see locate.ts). With `all`, everywhere; then only
 * indentation and blank lines may differ, because nobody looks at each place.
 */
export function replaceBlock(
  content: string,
  before: string,
  after: string,
  all: boolean,
): BlockResult {
  const text = splitText(content);
  const file = new Lines(text.lines);
  const split = (s: string) => s.replace(/\r\n/g, "\n").split("\n");
  const old = split(before);
  const next = split(after);
  const lines = diffLines(old, after === "" ? [] : next);
  const hunk: Hunk = { anchors: [], lines };
  for (let tier = 0; tier < (all ? 4 : TIERS.length); tier++) {
    for (const read of readings(lines)) {
      let hits = file.find(oldOf(read), TIERS[tier]);
      if (!hits.length) continue;
      if (hits.length > 1 && !all) {
        return { kind: "several", lines: hits.map((h) => firstOf(h) + 1) };
      }
      let free = -1;
      hits = hits.filter((h) => {
        if (firstOf(h) <= free) return false;
        free = lastOf(h);
        return true;
      });
      const changes = hits.map((hit) =>
        changeOf(file, { hunk, lines: read, hit, tier }),
      );
      const out = rewrite(
        text.lines.map((s, i) => ({ s, end: text.ends[i] })),
        changes,
        usualEnd(text),
      );
      return { kind: "done", content: joinText(text, out) };
    }
  }
  return { kind: "missing" };
}
