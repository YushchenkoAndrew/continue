import type { ToolExtras } from "../..";
import { ContextBudget, contextBudget } from "../../util/contextBudget";
import { estimateTokens } from "../../util/tokenEstimate";

/**
 * Read budget: how much a single tool may return, derived from the chat model's context window so
 * one result can never blow up a small context (see core/util/contextBudget.ts).
 */

/** For texts whose length is limited before they are there. */
const CHARS_PER_TOKEN = 3.2;

export function budgetOf(extras: Pick<ToolExtras, "config">): ContextBudget {
  return contextBudget(
    extras.config?.selectedModelByRole?.chat?.contextLength,
    extras.config?.contextBudget,
  );
}

/** What a read could return before there was a budget for all results. */
const formerly = (contextLength?: number) =>
  Math.round(Math.min(12_000, Math.max(1200, (contextLength || 8192) * 0.18)));

export function readTokens(extras: Pick<ToolExtras, "config">): number {
  const budget = budgetOf(extras);
  return budget.on("results")
    ? budget.result
    : formerly(extras.config?.selectedModelByRole?.chat?.contextLength);
}

export function computeReadBudgetTokens(contextLength?: number): number {
  return contextBudget(contextLength).result;
}

export function budgetTokensToChars(tokens: number): number {
  return Math.floor(tokens * CHARS_PER_TOKEN);
}

export function readBudgetChars(contextLength?: number): number {
  return budgetTokensToChars(computeReadBudgetTokens(contextLength));
}

export function splitLines(content: string): string[] {
  const lines = content.split(/\r?\n/);
  // A trailing newline is not an extra empty line
  if (lines.length > 1 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

export interface LineWindow {
  startLine: number; // 1-based, inclusive
  endLine: number; // 1-based, inclusive
  lines: string[];
  truncated: boolean; // true when more lines remain after endLine
}

/**
 * Take as many whole lines as fit in maxChars starting at startLine (1-based).
 * Always returns at least one line so progress is guaranteed.
 */
export function takeLineWindow(
  allLines: string[],
  startLine: number,
  maxChars: number,
  endLine?: number,
): LineWindow {
  const first = Math.max(1, startLine);
  const last = Math.min(allLines.length, endLine ?? allLines.length);
  const out: string[] = [];
  let used = 0;
  let i = first;
  for (; i <= last; i++) {
    const line = allLines[i - 1];
    const cost = line.length + 8; // newline + "NNNNN| " prefix
    if (out.length > 0 && used + cost > maxChars) break;
    out.push(line.length > 2000 ? line.slice(0, 2000) + " …[line cut]" : line);
    used += cost;
  }
  const end = first + out.length - 1;
  return {
    startLine: first,
    endLine: Math.max(end, first - 1),
    lines: out,
    truncated: end < allLines.length,
  };
}

/** The same with a limit in tokens, counted for the lines as they are returned. */
export function takeLinesWithin(
  allLines: string[],
  startLine: number,
  maxTokens: number,
  endLine?: number,
): LineWindow {
  const first = Math.max(1, startLine);
  const last = Math.min(allLines.length, endLine ?? allLines.length);
  let used = 0;
  let end = first - 1;
  while (end < last) {
    used += estimateTokens(`${end + 1}| ${allLines[end].slice(0, 2000)}\n`);
    if (end >= first && used > maxTokens) break;
    end++;
  }
  // the lines are few enough now; only what is too long in one of them is cut
  return takeLineWindow(allLines, first, Infinity, end);
}

export function formatNumberedLines(
  lines: string[],
  startLine: number,
): string {
  const width = String(startLine + lines.length - 1).length;
  return lines
    .map((l, i) => `${String(startLine + i).padStart(width, " ")}| ${l}`)
    .join("\n");
}

export function buildContinuationNote(params: {
  displayPath: string;
  window: LineWindow;
  totalLines: number;
  requestedEnd?: number;
  /** Of the text the lines are from. */
  version?: string;
}): string {
  const { window, totalLines, requestedEnd, version } = params;
  const of = `of ${totalLines}${version ? `; version ${version}` : ""}`;
  if (window.lines.length === 0) {
    return `[${params.displayPath} has ${totalLines} lines; nothing in that range]`;
  }
  const limit = requestedEnd ? Math.min(requestedEnd, totalLines) : totalLines;
  if (window.endLine >= limit) {
    return `[lines ${window.startLine}-${window.endLine} ${of}]`;
  }
  return (
    `[lines ${window.startLine}-${window.endLine} ${of}; output cut to fit the context budget. ` +
    `Continue with startLine=${window.endLine + 1}, or use file_outline / read_symbol to jump to a specific function.]`
  );
}

/**
 * Remove the "  12| " prefixes added by numbered reads: when every line has one and they count up,
 * as a read does. Text that only looks like it stays as it is.
 */
export function stripLineNumberPrefixes(text: string): string {
  const lines = text.split("\n");
  const prefix = /^\s*\d+\| ?/;
  const nonEmpty = lines.filter((l) => l.length > 0);
  if (nonEmpty.length === 0 || !nonEmpty.every((l) => prefix.test(l))) {
    return text;
  }
  const numbers = nonEmpty.map((l) => parseInt(l, 10));
  if (numbers.some((n, i) => i > 0 && n <= numbers[i - 1])) return text;
  return lines.map((l) => l.replace(prefix, "")).join("\n");
}
