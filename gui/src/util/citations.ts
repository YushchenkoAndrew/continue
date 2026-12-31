import type { ChatHistoryItem } from "core";
import { BuiltInToolNames as T } from "core/tools/builtIn";
import { sameAddress } from "core/tools/web/address";
import { renderChatMessage } from "core/util/messageContent";

const WEB = new Set<string>([
  T.WebSearch,
  T.SearchWeb,
  T.FetchUrl,
  T.FetchUrlContent,
  T.Research,
]);
const URLS = /https?:\/\/[^\s<>()[\]"'`]+/g;
const urlsOf = (text: string) =>
  (text.match(URLS) ?? []).map((u) => u.replace(/[.,;:!?*_]+$/, ""));

/**
 * After a look at the web an answer names its sources. One that no tool returned and the user did
 * not name is made up, or from memory, and is not left in the answer as if it had been read.
 */
export function unknownSources(
  history: ChatHistoryItem[],
  answer: string,
): string | undefined {
  const calls = history.flatMap((h) => h.toolCallStates ?? []);
  if (!calls.some((c) => WEB.has(c.toolCall.function.name) && c.output?.length))
    return undefined;
  const seen = new Set(
    [
      ...calls.flatMap((c) => (c.output ?? []).map((i) => i.content)),
      ...history
        .filter((h) => h.message.role === "user")
        .map((h) => renderChatMessage(h.message)),
    ].flatMap((t) => urlsOf(t).map(sameAddress)),
  );
  const known = [...seen];
  const unknown = [...new Set(urlsOf(answer.replace(/```[\s\S]*?```/g, " ")))]
    .filter((u) => {
      const a = sameAddress(u);
      // the start page of a site that was read is no claim about a page
      return !seen.has(a) && !known.some((k) => k.startsWith(`${a}/`));
    })
    .slice(0, 5);
  return unknown.length > 0
    ? `\n\nYour answer names ${unknown.join(", ")}, which no tool has returned. Name only pages you were given: open this one with fetch_url if it matters, or give the answer again without it and mark what has no source as unverified.`
    : undefined;
}
