import type { ContextItem } from "..";
import { BuiltInToolNames as T } from "../tools/builtIn";
import { stripAnsi } from "./ansi";
import { excerpt, TaskTargets } from "./relevance";
import { isFileLine, parseSearch, searchPage } from "./searchResults";
import { estimateTokens } from "./tokenEstimate";

/**
 * What of a tool result goes into the conversation. Every result passes through here, whatever
 * tool it is from: what fits its budget stays as it is, of the rest the part that matters most for
 * the next step is taken, and it is said what is missing and how to get it. The complete result
 * stays in the evidence registry, so nothing is lost and nothing has to run again for the rest.
 *
 * Pure: the same result, budget and task always give the same view.
 */

export interface ViewOptions {
  /** Tokens */
  budget: number;
  /** Correction of the estimate, from what the server counted. */
  factor?: number;
  /** Id of the kept result. */
  ref?: string;
  /** The rest can be asked for by that id (not in Chat mode, which has no tool for it). */
  byId?: boolean;
  targets?: TaskTargets;
  /** A part of the complete result, from 1. */
  part?: number;
  /** Only the lines around this text. */
  find?: string;
}
export interface ResultView {
  items: ContextItem[];
  /** complete: all of it. partial: something was left out, and it is said what. */
  status: "complete" | "partial";
  tokens: number;
  /** Of the complete result. */
  fullTokens: number;
}

const COMMANDS = new Set<string>([
  T.RunTerminalCommand,
  T.RunTests,
  T.RunChecks,
]);
const DIFFS = new Set<string>([T.GitShow, T.GitDiff, T.ViewDiff]);
/** A search serves to find the next place to read. */
const SEARCH_SHARE = 0.5;
/** Room for the line that says what was left out. */
const NOTE = 100;

const join = (items: ContextItem[]) => items.map((i) => i.content).join("\n");

export function viewOf(
  tool: string,
  items: ContextItem[],
  o: ViewOptions,
): ResultView {
  const factor = o.factor ?? 1;
  const count = (s: string) => estimateTokens(s, factor);
  // colours are for the chat; the model does not get them, so they do not count
  const text = stripAnsi(join(items));
  const fullTokens = count(text);
  const done = (
    out: ContextItem[],
    status: ResultView["status"],
  ): ResultView => ({
    items: out,
    status,
    tokens: count(stripAnsi(join(out))),
    fullTokens,
  });
  /** One item in place of all; short ones (warnings, marks) stay as they are. */
  const instead = (content: string): ContextItem[] => {
    const main = items.reduce(
      (a, b) => (b.content.length > a.content.length ? b : a),
      items[0],
    );
    return items.flatMap((i) =>
      i === main
        ? [{ ...i, content }]
        : i.hidden || i.content.length < 200
          ? [i]
          : [],
    );
  };
  const rest = (how: string) =>
    !o.byId || !o.ref ? "" : ` ${how} (get_task_state evidence="${o.ref}"`;

  if (o.find) {
    const found = around(text, o.find, o.budget - NOTE, count);
    return done(
      instead(
        `${found.text || `("${o.find}" is not in this result)`}\n[${o.ref ?? "result"}: ${found.hits} line${found.hits === 1 ? "" : "s"} with "${o.find}"${found.cut ? ", cut: use a longer text" : ""}]`,
      ),
      "partial",
    );
  }

  if (tool === T.GrepSearch && text.split("\n").some(isFileLine)) {
    const page = searchPage(
      parseSearch(text),
      Math.round((o.budget * SEARCH_SHARE) / factor),
      o.part,
      o.targets,
    );
    if (page.complete) return done(instead(page.text), "complete");
    const next = page.page < page.pages;
    return done(
      instead(
        `${page.text}\n[${o.ref ? `${o.ref}: ` : ""}page ${page.page} of ${page.pages}, ${page.shown} matches shown.${next ? `${rest("Next page, without searching again")}${o.byId && o.ref ? ` part=${page.page + 1}).` : ""} A narrower pattern finds a place faster.` : ""} Read the lines around a match with read_file startLine/endLine.]`,
      ),
      "partial",
    );
  }

  if (o.part !== undefined) {
    const parts = split(text, o.budget - NOTE, count);
    const at = Math.min(Math.max(1, o.part), parts.length);
    const { from, to, lines } = parts[at - 1];
    return done(
      instead(
        `${lines.join("\n")}\n[${o.ref ?? "result"}: part ${at} of ${parts.length}, its lines ${from}-${to}]`,
      ),
      parts.length === 1 ? "complete" : "partial",
    );
  }

  if (fullTokens <= o.budget) return done(items, "complete");

  const room = o.budget - NOTE;
  const parts = Math.max(2, Math.ceil(fullTokens / Math.max(1, room)));
  const { lines: kept, note } = COMMANDS.has(tool)
    ? pickLog(text, room, count)
    : DIFFS.has(tool)
      ? pickDiff(text, room, count, o.targets)
      : pickText(text, room, count, o.targets);
  return done(
    instead(
      `${kept}\n[${o.ref ? `${o.ref}: ` : ""}PARTIAL, about ${count(kept)} of ${fullTokens} tokens (estimated).${note ? ` ${note}` : ""}${o.byId && o.ref ? `${rest("The rest, without running it again")} part=1 to ${parts}, or find="text" for the lines around it).` : " Ask for less at once to see the rest."}]`,
    ),
    "partial",
  );
}

type Count = (s: string) => number;

/** The chosen lines in their order, with a mark for each gap. */
function show(lines: string[], keep: Set<number>): string {
  const out: string[] = [];
  let last = -1;
  const gap = (from: number, to: number) => {
    if (to >= from) out.push(`… ${to - from + 1} lines left out …`);
  };
  for (const i of [...keep].sort((a, b) => a - b)) {
    gap(last + 1, i - 1);
    out.push(clip(lines[i]));
    last = i;
  }
  gap(last + 1, lines.length - 1);
  return out.join("\n");
}
const MAX_LINE = 500;
const clip = (l: string) =>
  l.length > MAX_LINE
    ? `${l.slice(0, MAX_LINE)} …[${l.length - MAX_LINE} more characters]`
    : l;

/** Takes lines by priority until the room is used up. */
function taker(lines: string[], room: number, count: Count) {
  const keep = new Set<number>();
  let used = 0;
  return {
    keep,
    take(i: number, within = room): boolean {
      if (i < 0 || i >= lines.length || keep.has(i)) return true;
      const cost = count(`${clip(lines[i])}\n`);
      if (used + cost > within) return false;
      keep.add(i);
      used += cost;
      return true;
    },
  };
}

const PROBLEM =
  /\b(error|failed|failure|failing|exception|traceback|panic|fatal|cannot|not found|denied|undefined reference|assert\w*)\b|^\s*(●|✕|×|E\s{3})|\berr!/i;
const NO_PROBLEM =
  /\b(0|no) (errors?|failed|failures|failing)\b|\berrors?: 0\b/i;
const OUTCOME =
  /\b(exit(ed)?( with)?( code)?|status)\b.{0,12}\d|\b\d+ (passed|failed|passing|failing|skipped|errors?|warnings?)\b|→ (PASSED|FAILED|TIMED OUT)|^\s*(tests?|test suites?|test files)\s*:?\s+.*\d|\b(done|finished|built|compiled) in\b/i;

/** Of a command: how it began, how it ended, its outcome, and the first thing that went wrong. */
function pickLog(text: string, room: number, count: Count) {
  const lines = text.split("\n");
  const { keep, take } = taker(lines, room, count);
  const problems = lines.flatMap((l, i) =>
    PROBLEM.test(l) && !NO_PROBLEM.test(l) ? [i] : [],
  );
  for (let i = 0; i < 2; i++) take(i);
  for (let i = lines.length - 1; i >= lines.length - 6; i--) take(i);
  lines.forEach((l, i) => {
    if (OUTCOME.test(l)) take(i, room * 0.4);
  });
  if (problems.length > 0) {
    const first = problems[0];
    for (let i = first - 2; i <= first + 14; i++) take(i, room * 0.75);
  }
  for (const i of problems) take(i, room * 0.85);
  for (let i = lines.length - 1; i >= 0; i--) if (!take(i)) break;
  return {
    lines: show(lines, keep),
    note:
      problems.length > 0
        ? `${problems.length} lines look like a problem; the first is shown with what follows it.`
        : "Beginning and end are shown.",
  };
}

/** Of a diff: what it is about and all files, then the patches of the files that matter. */
function pickDiff(
  text: string,
  room: number,
  count: Count,
  targets?: TaskTargets,
) {
  const lines = text.split("\n");
  const starts = lines.flatMap((l, i) =>
    /^diff --git /.test(l) ||
    (/^--- \S/.test(l) && /^@@|^\(/.test(lines[i + 1] ?? ""))
      ? [i]
      : [],
  );
  if (starts.length === 0) return pickText(text, room, count, targets);
  const head = lines.slice(0, starts[0]);
  const patches = starts.map((s, k) => {
    const body = lines.slice(s, starts[k + 1] ?? lines.length);
    const path =
      /^diff --git a\/.* b\/(.*)$/.exec(body[0])?.[1] ?? body[0].slice(4);
    const low = `${path}\n${body.join("\n")}`.toLowerCase();
    let score = 0;
    for (const t of targets?.names ?? [])
      if (low.includes(t.toLowerCase())) score += 3;
    for (const t of targets?.words ?? []) if (low.includes(t)) score += 1;
    return { path, body, score, k };
  });
  const top = pickText(head.join("\n"), room * 0.4, count, targets, 0.8);
  let left = room - count(top.lines);
  const shown = new Map<number, string>();
  const missing: string[] = [];
  for (const p of [...patches].sort((a, b) => b.score - a.score || a.k - b.k)) {
    const whole = p.body.map(clip).join("\n");
    const cost = count(whole);
    if (cost <= left) {
      shown.set(p.k, whole);
      left -= cost;
      continue;
    }
    // the hunks of it that still fit
    const hunks: string[] = [p.body[0]];
    let some = 0;
    let used = count(p.body[0]);
    for (const h of p.body
      .slice(1)
      .join("\n")
      .split(/\n(?=@@)/)) {
      const c = count(h);
      if (used + c > left - 20) break;
      hunks.push(h);
      used += c;
      some++;
    }
    if (some > 0) {
      shown.set(p.k, `${hunks.join("\n")}\n… the rest of this file left out`);
      left -= used;
    }
    missing.push(some > 0 ? `${p.path} (from hunk ${some + 1})` : p.path);
  }
  return {
    lines: [top.lines, ...patches.flatMap((p) => shown.get(p.k) ?? [])].join(
      "\n",
    ),
    note: missing.length
      ? `Patches left out: ${missing.slice(0, 8).join(", ")}${missing.length > 8 ? `, and ${missing.length - 8} more` : ""}; one file at a time with path=.`
      : "",
  };
}

/** Of any other text: its beginning, its end, and in between what the task is about. */
function pickText(
  text: string,
  room: number,
  count: Count,
  targets?: TaskTargets,
  headShare = 0.45,
) {
  const lines = text.split("\n");
  if (count(text) <= room) return { lines: text, note: "" };
  const { keep, take } = taker(lines, room, count);
  if (targets) {
    const said = new Set(
      excerpt(text, targets, Math.round(room * 1.2)).split("\n"),
    );
    said.delete("  …");
    lines.forEach((l, i) => {
      if (said.has(l)) take(i, room * 0.4);
    });
  }
  const before = room * (targets ? 0.4 + headShare * 0.6 : headShare + 0.4);
  for (let i = 0; i < lines.length; i++) if (!take(i, before)) break;
  for (let i = lines.length - 1; i >= 0; i--) if (!take(i)) break;
  return { lines: show(lines, keep), note: "" };
}

function split(text: string, room: number, count: Count) {
  const parts: { from: number; to: number; lines: string[] }[] = [];
  let now: string[] = [];
  let used = 0;
  const lines = text.split("\n");
  lines.forEach((l, i) => {
    const line = clip(l);
    const cost = count(`${line}\n`);
    if (now.length > 0 && used + cost > room) {
      parts.push({ from: i - now.length + 1, to: i, lines: now });
      now = [];
      used = 0;
    }
    now.push(line);
    used += cost;
  });
  parts.push({
    from: lines.length - now.length + 1,
    to: lines.length,
    lines: now,
  });
  return parts;
}

const AROUND = 4;
function around(text: string, find: string, room: number, count: Count) {
  const lines = text.split("\n");
  const want = find.toLowerCase();
  const hits = lines.flatMap((l, i) =>
    l.toLowerCase().includes(want) ? [i] : [],
  );
  const { keep, take } = taker(lines, room, count);
  let cut = false;
  for (const h of hits)
    for (const d of Array.from(
      { length: AROUND * 2 + 1 },
      (_, k) => k - AROUND,
    ))
      if (!take(h + d)) cut = true;
  const out: string[] = [];
  let last = -1;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (last >= 0 && i > last + 1) out.push("…");
    out.push(clip(lines[i]));
    last = i;
  }
  return { text: out.join("\n"), hits: hits.length, cut };
}
