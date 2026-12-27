import { BuiltInToolNames } from "../tools/builtIn";

/**
 * Not every tool belongs in every request: each tool definition costs prompt tokens on every step,
 * and a local model works better with fewer, more relevant tools. The Git tools are only sent
 * once the conversation is about Git, and then stay (the tool list is part of the prompt prefix a
 * local server caches, so it only changes once per conversation, not back and forth).
 */

export const GIT_TOOL_NAMES: ReadonlySet<string> = new Set([
  BuiltInToolNames.GitStatus,
  BuiltInToolNames.GitLog,
  BuiltInToolNames.GitShow,
  BuiltInToolNames.GitDiff,
  BuiltInToolNames.GitFileHistory,
  BuiltInToolNames.GitBlame,
  BuiltInToolNames.GitChangedFiles,
  BuiltInToolNames.GitSearchCommits,
]);

/**
 * Wanting the history of the code does not always say "git": "who last changed this", "what did we
 * do this week", "when did this break". A missed request leaves the model without the tools, a
 * needless match only adds about 1.2k tokens, so the net is wide on purpose.
 */
const GIT_WORDS =
  /\b(git|commits?|committed|branch(es)?|diffs?|blame|changelog|merged?|rebase[ds]?|revisions?|uncommitted|unstaged|staged|HEAD|pull request|what changed|what (did|have) (we|i|you|they) (change|do|done|work|implement|add|fix|ship)|what i (did|worked|changed)|who (last |first )?(changed|edited|modified|wrote|touched|introduced|broke|added|removed)|(last|first) (modified|changed|edited|touched)|when (was|did|were|is) .{0,60}(added|introduced|changed|removed|broke|modified|written|created)|(recent|latest|past|previous|earlier) (changes|work|edits|versions?)|release notes|regression|bisect|when (did|does|was) (this|it|that) (break|start|stop|fail)|stopped working|used to work|introduced (in|by|when)|since (yesterday|last|monday|tuesday|wednesday|thursday|friday|\d)|(this|last) (week|month|sprint)|history|progress (report|summary)|work (done|so far)|report)\b|\/report/i;

export function mentionsGit(text: string): boolean {
  return GIT_WORDS.test(text.slice(0, 6000));
}

const GIT_PROVIDERS = /^(git|commits?|diff)$/i;

/** True when the message carries something picked with @git, @commits or @diff. */
export function usesGitContext(providerTitles: Iterable<string>): boolean {
  for (const t of providerTitles) if (GIT_PROVIDERS.test(t)) return true;
  return false;
}

const sticky = new Map<string, boolean>();

export function gitToolsWanted(
  sessionId: string,
  lastUserText: string,
  toolNamesUsedInHistory: Iterable<string>,
  contextProviderTitles: Iterable<string> = [],
): boolean {
  if (sticky.get(sessionId)) return true;
  let wanted =
    mentionsGit(lastUserText) || usesGitContext(contextProviderTitles);
  if (!wanted) {
    for (const n of toolNamesUsedInHistory) {
      if (GIT_TOOL_NAMES.has(n)) {
        wanted = true;
        break;
      }
    }
  }
  if (wanted) {
    sticky.set(sessionId, true);
    // keep the map small in long-running windows
    if (sticky.size > 200) sticky.delete(sticky.keys().next().value as string);
  }
  return wanted;
}

export function filterToolsByRelevance<
  T extends { function: { name: string } },
>(tools: T[], wantGit: boolean): T[] {
  return wantGit
    ? tools
    : tools.filter((t) => !GIT_TOOL_NAMES.has(t.function.name));
}

/** For tests. */
export function resetToolRelevance(): void {
  sticky.clear();
}
