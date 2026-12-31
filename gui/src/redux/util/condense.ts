import { ChatHistoryItem } from "core";
import { BuiltInToolNames as T } from "core/tools/builtIn";
import { renderChatMessage } from "core/util/messageContent";
import { OLD_REASONING_CHARS, REASONING_CHARS } from "./constructMessages";

/**
 * Makes room in a long conversation without a model and without losing track of what was found:
 * older tool results are replaced by their id, their summary and the lines that matter for the
 * task. The full result stays in the evidence registry and in the session, and can be had back
 * without running anything.
 *
 * This comes before the conversation is summarised by a model, which keeps a few hundred words of
 * everything but the last steps. What is shortened stays shortened, in the same words, so the
 * start of the request does not change from step to step (llama.cpp keeps what it processed).
 */

export interface OutputInfo {
  ref?: string;
  summary: string;
  /** Of the file, as the result said. */
  version?: string;
  /** `FR3`: what is known about the file. */
  review?: string;
}
/** Name of the output of a call that was answered by pointing at an earlier result. */
export const ALREADY_KNOWN = "Already known";

export interface CondenseHelp {
  refOf(callId: string): string | undefined;
  info(callId: string, tool: string, args: any, output: string): OutputInfo;
  excerpt(text: string, maxChars: number): string;
  /** The parts of source that are worked with, whole; "" if that cannot be told. */
  focus?(text: string, maxChars: number): string;
  /** Results can be asked for by id; Chat mode does not have the tool for that. */
  byId: boolean;
  /** Has to stay as it is: the last failure, and what could not be had back. */
  needed?(callId: string, tool: string, args: any): boolean;
}

export interface CondenseLimits {
  /** So many of the latest rounds of calls stay as they are; 0: not even the last one. */
  protect?: number;
  /** Do nothing if less than this many tokens would be freed. */
  minimum?: number;
}

const CHARS_PER_TOKEN = 3.2;
const EXCERPT = { lookup: 400, read: 900 };
/** Of source that was read, so much stays at first; only if that is not enough the lines above. */
const FOCUS = { chars: 2800, share: 0.35 };
/** Shorter results are not worth a change of the request; a few lines of source least of all. */
const MIN_CHARS = { parts: 1600, withExcerpt: 700, withoutExcerpt: 260 };
/** The first to go: what mostly served to find the next step. */
const LOOKUPS = new Set<string>([
  T.UpdatePlan,
  T.SaveTaskState,
  T.GetTaskState,
  T.GrepSearch,
  T.FileGlobSearch,
  T.LSTool,
  T.CodebaseTool,
  T.FileOutline,
  T.ProjectMap,
  T.DependencyGraph,
  T.FindTests,
  T.GitStatus,
  T.GitLog,
  T.GitBranches,
  T.GitSearchCommits,
  T.GitFileHistory,
  T.GitInspect,
  T.FindCapabilities,
  T.ProjectInspect,
  T.ApiInspect,
  T.FileInspect,
  T.SystemInspect,
  T.DbFindConfig,
]);
const READS = new Set<string>([T.ReadFile, T.ReadFileRange, T.ReadSymbol]);

interface Done {
  text: string;
  chars: number;
  /** What is left of it: parts of the source, single lines, or only what it was. */
  level: Level;
}
const enum Level {
  nothing,
  lines,
  parts,
}
const bySession = new Map<string, Map<string, Done>>();
const MAX_SESSIONS = 5;

export function condensedOutputs(
  sessionId: string,
): ReadonlyMap<string, string> {
  return new Map(
    [...(bySession.get(sessionId) ?? [])].map(([id, d]) => [id, d.text]),
  );
}

/** Where in the history the steps begin whose reasoning still goes along as it is. */
const recentFrom = new Map<string, number>();
export const recentStepsFrom = (sessionId: string) =>
  recentFrom.get(sessionId) ?? 0;

/** For tests, and when a session is gone. */
export function forgetCondensed(sessionId: string) {
  bySession.delete(sessionId);
  recentFrom.delete(sessionId);
}

const reasoningOf = (h: ChatHistoryItem) =>
  h.message.role === "thinking"
    ? renderChatMessage(h.message)
    : (h.reasoning?.text ?? "");

/**
 * Shortens results until about `wanted` tokens are freed, the least useful first. Of source the parts
 * that are worked with stay. Only where that does not even free what is `needed` do they go, too. The results of the last step stay
 * as they are, unless `protect: 0` says that they alone do not fit. Everything is decided before
 * anything is changed: a small gain is not worth having the server process the conversation again.
 * Returns how many changed.
 */
export function condense(
  sessionId: string,
  history: ChatHistoryItem[],
  tokens: { wanted: number; needed: number },
  help: CondenseHelp,
  /** Outputs that something else already replaces. */
  replaced: ReadonlyMap<string, string> = new Map(),
  { protect = 1, minimum = 0 }: CondenseLimits = {},
): number {
  const kept = bySession.get(sessionId) ?? new Map<string, Done>();
  const done = new Map(kept);
  const from = history.findLastIndex((h) => h.conversationSummary) + 1;
  const steps = history
    .slice(from)
    .filter((h) => h.toolCallStates?.some((c) => c.output?.length));
  // of a result that was handed back later, the later one counts
  const lastWith = new Map<string, string>();
  const askedFor = new Map<string, number>();
  for (const step of steps)
    for (const c of step.toolCallStates!) {
      const id = c.toolCall.id ?? c.toolCallId;
      const ref = help.refOf(id);
      if (!ref) continue;
      lastWith.set(ref, id);
      askedFor.set(ref, (askedFor.get(ref) ?? 0) + 1);
    }
  const open = steps.flatMap((step, i) =>
    i >= steps.length - protect
      ? []
      : step.toolCallStates!.flatMap((c) => {
          const id = c.toolCall.id ?? c.toolCallId;
          const text = (c.output ?? []).map((o) => o.content).join("\n");
          if (!text || replaced.has(id)) return [];
          const tool = c.toolCall.function?.name ?? "";
          if (protect > 0 && help.needed?.(id, tool, c.parsedArgs)) return [];
          // the step before the last is what the model is working from
          const near = i >= steps.length - 2 ? 3 : 0;
          const ref = help.refOf(id);
          const again =
            ref && lastWith.get(ref) !== id
              ? `[${ref}: the same result follows below]`
              : c.output?.[0]?.name === ALREADY_KNOWN
                ? "[a repeated call, answered from what was known]"
                : undefined;
          // it went out before and was asked for again: the task needs it
          const missed = !again && !!ref && askedFor.get(ref)! > 1;
          const rank =
            LOOKUPS.has(tool) || again
              ? 0
              : missed
                ? 6
                : READS.has(tool)
                  ? 2
                  : 1;
          return [
            { id, tool, text, again, args: c.parsedArgs, order: rank + near },
          ];
        }),
  );
  open.sort((a, b) => a.order - b.order);

  let freed = 0;
  let n = 0;
  // the reasoning of the same steps: it led to calls whose results are taken out now
  const recent = steps[steps.length - Math.max(1, protect)];
  const until = recent ? history.indexOf(recent) : 0;
  const before = recentStepsFrom(sessionId);
  const asked = history.findLastIndex((h) => h.message.role === "user");
  for (let i = Math.max(before, asked + 1, from); i < until; i++)
    freed +=
      Math.max(
        0,
        Math.min(reasoningOf(history[i]).length, REASONING_CHARS) -
          OLD_REASONING_CHARS,
      ) / CHARS_PER_TOKEN;
  if (freed > 0) n++;
  const shorten = (x: (typeof open)[number], level: Level) => {
    const now = done.get(x.id);
    if (now && now.level <= level) return;
    const chars = now?.text.length ?? x.text.length;
    const least =
      level === Level.parts && READS.has(x.tool)
        ? MIN_CHARS.parts
        : level
          ? MIN_CHARS.withExcerpt
          : MIN_CHARS.withoutExcerpt;
    if (!x.again && chars < least) return;
    if (x.again) {
      done.set(x.id, {
        text: x.again,
        chars: x.text.length,
        level: Level.nothing,
      });
      freed += (chars - x.again.length) / CHARS_PER_TOKEN;
      n++;
      return;
    }
    const { ref, summary, version, review } = help.info(
      x.id,
      x.tool,
      x.args,
      x.text,
    );
    const reading = READS.has(x.tool);
    const parts =
      level === Level.parts && reading
        ? (help.focus?.(
            x.text,
            Math.min(FOCUS.chars, x.text.length * FOCUS.share),
          ) ?? "")
        : "";
    const lines =
      parts ||
      (level
        ? help.excerpt(x.text, reading ? EXCERPT.read : EXCERPT.lookup)
        : "");
    const back = !ref
      ? ""
      : READS.has(x.tool) && help.byId
        ? ` read_file with startLine and endLine gives exact lines back, get_task_state evidence="${ref}" all of it.`
        : help.byId
          ? ` In full, without running it again: get_task_state evidence="${ref}".`
          : " The same call returns it in full, without running it again.";
    const text = [
      `[${ref ? `${ref}, ` : ""}shortened to make room: ${x.tool} ${summary}${version ? `, version ${version}` : ""}${review ? `, file review ${review}` : ""}.${back}${parts ? " The parts of it that the task is about, unchanged:" : lines ? " Lines that matter for the task:" : ""}]`,
      ...(lines ? [lines] : []),
    ].join("\n");
    if (text.length > chars * 0.8) return;
    done.set(x.id, {
      text,
      chars: x.text.length,
      level: parts ? Level.parts : lines ? Level.lines : Level.nothing,
    });
    freed += (chars - text.length) / CHARS_PER_TOKEN;
    n++;
  };
  for (const x of open) if (freed < tokens.wanted) shorten(x, Level.parts);
  for (const x of open) if (freed < tokens.needed) shorten(x, Level.lines);
  for (const x of open) if (freed < tokens.needed) shorten(x, Level.nothing);
  if (n === 0 || freed < minimum) return 0;

  if (until > before) recentFrom.set(sessionId, until);
  bySession.delete(sessionId);
  bySession.set(sessionId, done);
  while (bySession.size > MAX_SESSIONS)
    bySession.delete(bySession.keys().next().value!);
  return n;
}
