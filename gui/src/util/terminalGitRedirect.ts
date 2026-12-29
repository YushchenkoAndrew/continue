import { ChatHistoryItem, Tool } from "core";
import { BuiltInToolNames, GIT_TOOL_NAMES } from "core/tools/builtIn";
import {
  gitRedirectMessage,
  nativeGitCalls,
  userAsksForShell,
} from "core/util/gitShell";
import { renderChatMessage } from "core/util/messageContent";
import { knownResult } from "./taskExecution";

/**
 * The reply to a terminal call that the git_* tools cover, or undefined to leave the call alone:
 * when a tool it maps to is not offered, when the user asked for the command, after a Git tool
 * failed in this turn, or when the model insists by sending the same command again.
 */
export function terminalGitRedirect(
  sessionId: string,
  history: ChatHistoryItem[],
  activeTools: Tool[],
  toolCallId: string,
  command: unknown,
): string | undefined {
  if (typeof command !== "string") return undefined;
  const calls = nativeGitCalls(command);
  if (!calls) return undefined;
  const offered = new Set(activeTools.map((t) => t.function.name));
  if (!calls.every((c) => offered.has(c.name))) return undefined;

  let start = history.length - 1;
  while (start >= 0 && history[start].message.role !== "user") start--;
  const user = history[start]?.message;
  if (user && userAsksForShell(renderChatMessage(user))) return undefined;

  for (const item of history.slice(start + 1)) {
    for (const tc of item.toolCallStates ?? []) {
      if (tc.toolCallId === toolCallId) continue;
      const name = tc.toolCall.function.name;
      if (GIT_TOOL_NAMES.has(name) && tc.status === "errored") return undefined;
      if (
        name === BuiltInToolNames.RunTerminalCommand &&
        tc.parsedArgs?.command === command
      ) {
        return undefined;
      }
    }
  }
  const known = calls
    .map((c) => knownResult(sessionId, c.name, c.args))
    .filter((k): k is string => !!k);
  return `${gitRedirectMessage(calls)}${known.length ? ` You already asked for this: ${known.join("; ")}.` : ""}`;
}
