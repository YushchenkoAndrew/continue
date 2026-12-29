import { ChatHistoryItem } from "core";
import { BuiltInToolNames as T } from "core/tools/builtIn";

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
}
/** Name of the output of a call that was answered by pointing at an earlier result. */
export const ALREADY_KNOWN = "Already known";

export interface CondenseHelp {
  refOf(callId: string): string | undefined;
  info(callId: string, tool: string, args: any, output: string): OutputInfo;
  excerpt(text: string, maxChars: number): string;
  /** Results can be asked for by id; Chat mode does not have the tool for that. */
  byId: boolean;
}

const CHARS_PER_TOKEN = 3.2;
const EXCERPT = { lookup: 400, read: 900 };
/** Shorter results are not worth a change of the request. */
const MIN_CHARS = { withExcerpt: 700, withoutExcerpt: 260 };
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
]);
const READS = new Set<string>([T.ReadFile, T.ReadFileRange, T.ReadSymbol]);

interface Done {
  text: string;
  chars: number;
  excerpt: boolean;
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

/** For tests, and when a session is gone. */
export function forgetCondensed(sessionId: string) {
  bySession.delete(sessionId);
}

/**
 * Shortens results until about `wanted` tokens are freed, the least useful first. Only where that
 * does not even free what is `needed` do the kept lines go, too. The results of the last step stay
 * as they are, unless `all` says that they alone do not fit. Returns how many changed.
 */
export function condense(
  sessionId: string,
  history: ChatHistoryItem[],
  tokens: { wanted: number; needed: number },
  help: CondenseHelp,
  /** Outputs that something else already replaces. */
  replaced: ReadonlyMap<string, string> = new Map(),
  all = false,
): number {
  const done = bySession.get(sessionId) ?? new Map<string, Done>();
  const from = history.findLastIndex((h) => h.conversationSummary) + 1;
  const steps = history
    .slice(from)
    .filter((h) => h.toolCallStates?.some((c) => c.output?.length));
  // of a result that was handed back later, the later one counts
  const lastWith = new Map<string, string>();
  for (const step of steps)
    for (const c of step.toolCallStates!) {
      const id = c.toolCall.id ?? c.toolCallId;
      const ref = help.refOf(id);
      if (ref) lastWith.set(ref, id);
    }
  const open = steps.flatMap((step, i) =>
    i === steps.length - 1 && !all
      ? []
      : step.toolCallStates!.flatMap((c) => {
          const id = c.toolCall.id ?? c.toolCallId;
          const text = (c.output ?? []).map((o) => o.content).join("\n");
          if (!text || replaced.has(id)) return [];
          const tool = c.toolCall.function?.name ?? "";
          // the step before the last is what the model is working from
          const near = i >= steps.length - 2 ? 3 : 0;
          const ref = help.refOf(id);
          const again =
            ref && lastWith.get(ref) !== id
              ? `[${ref}: the same result follows below]`
              : c.output?.[0]?.name === ALREADY_KNOWN
                ? "[a repeated call, answered from what was known]"
                : undefined;
          const rank = LOOKUPS.has(tool) || again ? 0 : READS.has(tool) ? 2 : 1;
          return [
            { id, tool, text, again, args: c.parsedArgs, order: rank + near },
          ];
        }),
  );
  open.sort((a, b) => a.order - b.order);

  let freed = 0;
  let n = 0;
  const shorten = (x: (typeof open)[number], excerpt: boolean) => {
    const now = done.get(x.id);
    if (now && (!now.excerpt || excerpt)) return;
    const chars = now?.text.length ?? x.text.length;
    if (chars < (excerpt ? MIN_CHARS.withExcerpt : MIN_CHARS.withoutExcerpt))
      return;
    if (x.again) {
      done.set(x.id, { text: x.again, chars: x.text.length, excerpt: false });
      freed += (chars - x.again.length) / CHARS_PER_TOKEN;
      n++;
      return;
    }
    const { ref, summary } = help.info(x.id, x.tool, x.args, x.text);
    const lines = excerpt
      ? help.excerpt(x.text, READS.has(x.tool) ? EXCERPT.read : EXCERPT.lookup)
      : "";
    const back = !ref
      ? ""
      : help.byId
        ? ` In full, without running it again: get_task_state evidence="${ref}".`
        : " The same call returns it in full, without running it again.";
    const text = [
      `[${ref ? `${ref}, ` : ""}shortened to make room: ${x.tool} ${summary}.${back}${lines ? " Lines that matter for the task:" : ""}]`,
      ...(lines ? [lines] : []),
    ].join("\n");
    if (text.length > chars * 0.8) return;
    done.set(x.id, { text, chars: x.text.length, excerpt: !!lines });
    freed += (chars - text.length) / CHARS_PER_TOKEN;
    n++;
  };
  for (const x of open) if (freed < tokens.wanted) shorten(x, true);
  for (const x of open) if (freed < tokens.needed) shorten(x, false);

  bySession.delete(sessionId);
  bySession.set(sessionId, done);
  while (bySession.size > MAX_SESSIONS)
    bySession.delete(bySession.keys().next().value!);
  return n;
}
