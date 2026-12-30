import { ChatHistoryItem } from "core";
import {
  buildCompactionLedger,
  endsInLatestTask,
  stripLedger,
} from "core/util/compactionLedger";
import { renderChatMessage } from "core/util/messageContent";
import { estimateTokens } from "core/util/tokenEstimate";

/** Compact when the prompt uses this share of the usable context, or core already pruned. */
export const COMPACTION_THRESHOLD = 0.7;
/** Shortening old tool results goes on until this share is left. */
export const CONDENSE_TO = 0.5;
/** Number of most recent assistant steps (with their tool results) that stay verbatim. */
export const KEEP_RECENT_ASSISTANT_STEPS = 2;

export const COMPACTION_PROMPT =
  "Write a compact working brief so a coding agent can continue this task after older messages are dropped. " +
  "Use these sections, in order: GOAL, DONE (files changed, with paths), FINDINGS (exact file paths, symbols, line numbers), " +
  "DECISIONS AND CONSTRAINTS (including rules the user stated), NEXT STEPS. " +
  "Be specific and terse (under 350 words). Only state facts present in the transcript; never invent paths or results.";

export function shouldCompact(params: {
  contextPercentage: number | undefined;
  didPrune: boolean;
}): boolean {
  return (
    params.didPrune ||
    (params.contextPercentage !== undefined &&
      params.contextPercentage >= COMPACTION_THRESHOLD)
  );
}

/**
 * Index of the history item that should carry the summary: everything up to and
 * including it is replaced by the summary. Returns undefined when there is not
 * enough older history to be worth summarising.
 */
export function pickCompactionIndex(
  history: ChatHistoryItem[],
  keepSteps = KEEP_RECENT_ASSISTANT_STEPS,
): number | undefined {
  // Start after any previous summary so we only summarise new material.
  const assistantIdx: number[] = [];
  history.forEach((h, i) => {
    if (h.message.role === "assistant") assistantIdx.push(i);
  });
  if (assistantIdx.length <= keepSteps) return undefined;
  const firstKept = assistantIdx[assistantIdx.length - keepSteps];
  const idx = firstKept - 1;
  // Must contain at least a user message and one assistant step to summarise.
  return idx >= 1 ? idx : undefined;
}

/** More than this many of the latest steps are not kept, however short they are. */
const MOST_STEPS = 12;

/**
 * How many of the latest steps can stay as they are when the older conversation is replaced: as many
 * as fit into `tokens`, at least the usual number. What stays does not have to be read again.
 */
export function stepsThatFit(
  history: ChatHistoryItem[],
  replaced: ReadonlyMap<string, string>,
  tokens: number,
): number {
  let left = tokens;
  let steps = 0;
  for (let i = history.length - 1; i > 0 && steps < MOST_STEPS; i--) {
    const h = history[i];
    if (h.conversationSummary || h.message.role === "user") break;
    if (h.message.role !== "assistant") continue;
    const calls = h.toolCallStates ?? [];
    left -= estimateTokens(
      [
        renderChatMessage(h.message),
        ...calls.map((c) => c.toolCall.function?.arguments ?? ""),
        ...calls.map(
          (c) =>
            replaced.get(c.toolCall.id ?? c.toolCallId) ??
            (c.output ?? []).map((o) => o.content).join("\n"),
        ),
      ].join("\n"),
    );
    if (left < 0) break;
    steps++;
  }
  // something older has to be left to replace
  while (
    steps > KEEP_RECENT_ASSISTANT_STEPS &&
    pickCompactionIndex(history, steps) === undefined
  )
    steps--;
  return Math.max(KEEP_RECENT_ASSISTANT_STEPS, steps);
}

function clip(text: string, max: number): string {
  const t = text.replace(/\s+\n/g, "\n").trim();
  return t.length > max ? `${t.slice(0, max)} …[+${t.length - max} chars]` : t;
}

function lastUserTextBefore(
  history: ChatHistoryItem[],
  endIdx: number,
): string | undefined {
  for (let i = endIdx; i >= 0; i--) {
    const m = history[i].message;
    if (m.role === "user") return renderChatMessage(m);
  }
  return undefined;
}

export function buildTranscript(
  history: ChatHistoryItem[],
  endIdx: number,
  maxChars: number,
): string {
  // Begin after the previous summary, which is passed separately.
  let start = 0;
  for (let i = endIdx; i >= 0; i--) {
    if (history[i].conversationSummary) {
      start = i + 1;
      break;
    }
  }
  const parts: string[] = [];
  for (let i = start; i <= endIdx; i++) {
    const item = history[i];
    const m = item.message;
    if (m.role === "user") {
      parts.push(`USER: ${clip(renderChatMessage(m), 2000)}`);
    } else if (m.role === "assistant") {
      const text = renderChatMessage(m);
      if (text.trim()) parts.push(`ASSISTANT: ${clip(text, 1000)}`);
      for (const tc of item.toolCallStates ?? []) {
        const args = clip(JSON.stringify(tc.parsedArgs ?? {}), 240);
        const out = (tc.output ?? []).map((o) => o.content).join("\n");
        parts.push(
          `TOOL ${tc.toolCall.function.name}(${args}) -> ${tc.status}${out ? `: ${clip(out, 450)}` : ""}`,
        );
      }
    }
  }
  let text = parts.join("\n");
  if (text.length > maxChars) {
    // Keep the head (original goal) and the tail (latest progress).
    const head = Math.floor(maxChars * 0.25);
    text = `${text.slice(0, head)}\n…[middle omitted]…\n${text.slice(text.length - (maxChars - head))}`;
  }
  return text;
}

export function buildCompactionPrompt(
  history: ChatHistoryItem[],
  endIdx: number,
  contextLength: number,
): string {
  const maxChars = Math.max(6000, Math.floor(contextLength * 3.2 * 0.5));
  let previous = "";
  for (let i = endIdx; i >= 0; i--) {
    const s = history[i].conversationSummary;
    if (s) {
      previous = stripLedger(s);
      break;
    }
  }
  return [
    COMPACTION_PROMPT,
    previous
      ? `\nPREVIOUS BRIEF (merge, drop outdated details):\n${clip(previous, 4000)}`
      : "",
    `\nTRANSCRIPT:\n${buildTranscript(history, endIdx, maxChars)}`,
  ].join("\n");
}

/** Why what the model wrote cannot take the place of the conversation, or undefined. */
export function briefProblem(
  brief: string,
  history: ChatHistoryItem[],
  endIdx: number,
): string | undefined {
  const text = brief.trim();
  if (text.length < 80) return "the summary is nearly empty";
  if (/<\/?(tool_call|function=|tool_response)/.test(text))
    return "the summary contains the markup of tool calls";
  if (!/goal|task|user|request/i.test(text))
    return "the summary does not say what the task is";
  const last = history
    .slice(0, endIdx + 1)
    .filter((h) => h.message.role === "assistant")
    .map((h) => renderChatMessage(h.message).replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .at(-1);
  const flat = text.replace(/\s+/g, " ");
  if (
    last &&
    last.length > 80 &&
    flat.includes(last.slice(0, 200)) &&
    flat.length < last.length * 1.5
  )
    return "the summary repeats the last answer";
  return undefined;
}

/**
 * Two things are attached by code, not by the summariser: the Agent Runtime State block (plan,
 * working set, recent operations, last error, next step; shared with manual compaction), or, when
 * there is none for this task, the ledger rebuilt from the history; and the latest user request
 * verbatim, which a summariser can distort and which is the single most important thing to
 * preserve.
 */
export function finalizeSummary(
  briefing: string,
  history: ChatHistoryItem[],
  endIdx: number,
  agentState = "",
  kept: { request?: string; evidence: string } = { evidence: "" },
): string {
  const lastUser = lastUserTextBefore(history, endIdx);
  const parts = [briefing.trim()];
  const carried =
    agentState && endsInLatestTask(history, endIdx)
      ? agentState
      : buildCompactionLedger(history, endIdx);
  if (carried) parts.push(carried);
  if (kept.evidence) parts.push(kept.evidence);
  // "continue" is the latest request, but not what the task is
  if (kept.request && !lastUser?.trim().startsWith(kept.request.slice(0, 60)))
    parts.push(`REQUEST THIS TASK STARTED WITH (verbatim):\n${kept.request}`);
  if (lastUser) {
    parts.push(`LATEST USER REQUEST (verbatim):\n${clip(lastUser, 3000)}`);
  }
  return parts.join("\n\n");
}
