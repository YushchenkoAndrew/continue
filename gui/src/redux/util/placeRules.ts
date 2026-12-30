import {
  ChatMessage,
  ContextItemWithId,
  RuleWithSource,
  ToolResultChatMessage,
  UserChatMessage,
} from "core";
import {
  getApplicableRules,
  isGlobalRule,
} from "core/llm/rules/getSystemMessageWithRules";
import { RulePolicies } from "core/llm/rules/types";

interface MessageWithContextItems {
  ctxItems: ContextItemWithId[];
  message: ChatMessage;
}

/**
 * Where the user's rules go in a conversation with a local server.
 *
 * A rule with `globs` applies once a file it is about turns up. In the system message it would come
 * and go with the latest message, and each time the server would have to process the whole
 * conversation again, which takes minutes on a small machine. So such a rule is written once, behind
 * the message that made it apply, and holds from there on. Rules that apply from the beginning are
 * in the system message as before.
 *
 * Decided from the conversation alone, so every request puts a rule in the same place. `earlier` is
 * what a compaction has replaced: a rule from there is in the system message.
 */
export function placeRules(
  msgs: MessageWithContextItems[],
  earlier: ContextItemWithId[],
  rules: RuleWithSource[],
  policies: RulePolicies,
): { system: RuleWithSource[]; later: Map<number, RuleWithSource[]> } {
  const system: RuleWithSource[] = [];
  const later = new Map<number, RuleWithSource[]>();
  const first = msgs.findIndex((m) => m.message.role === "user");
  for (const rule of rules) {
    if (policies[rule.name || ""] === "off") continue;
    if (
      isGlobalRule(rule) ||
      getApplicableRules(undefined, [rule], earlier, policies).length > 0
    ) {
      system.push(rule);
      continue;
    }
    const at = msgs.findIndex(
      ({ message, ctxItems }) =>
        (message.role === "user" || message.role === "tool") &&
        getApplicableRules(
          message as UserChatMessage | ToolResultChatMessage,
          [rule],
          ctxItems,
          policies,
        ).length > 0,
    );
    if (at < 0) continue;
    if (at <= first) system.push(rule);
    else later.set(at, [...(later.get(at) ?? []), rule]);
  }
  return { system, later };
}

/** The message with the rules behind it that hold from here on. */
export function withLaterRules(
  message: ChatMessage,
  rules: RuleWithSource[],
): ChatMessage {
  const text = rules
    .map(
      (r) =>
        `\n\n<user_rule${r.name ? ` name=${JSON.stringify(r.name)}` : ""}>\nThe user set this rule for files like the one above. It is no part of the result and holds from here on.\n\n${r.rule}\n</user_rule>`,
    )
    .join("");
  return {
    ...message,
    content: Array.isArray(message.content)
      ? [...message.content, { type: "text", text }]
      : `${message.content}${text}`,
  } as ChatMessage;
}
