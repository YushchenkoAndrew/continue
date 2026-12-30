import {
  ChatHistoryItem,
  ChatMessage,
  ContextItemWithId,
  RuleMetadata,
  RuleWithSource,
  TextMessagePart,
  ToolResultChatMessage,
  UserChatMessage,
} from "core";
import { chatMessageIsEmpty } from "core/llm/messages";
import {
  getSystemMessageWithRules,
  withRules,
} from "core/llm/rules/getSystemMessageWithRules";
import { RulePolicies } from "core/llm/rules/types";
import { BuiltInToolNames } from "core/tools/builtIn";
import {
  CANCELLED_TOOL_CALL_MESSAGE,
  ERRORED_TOOL_CALL_OUTPUT_MESSAGE,
  NO_TOOL_CALL_OUTPUT_MESSAGE,
} from "core/tools/constants";
import { convertToolCallStatesToSystemCallsAndOutput } from "core/tools/systemMessageTools/convertSystemTools";
import { SystemMessageToolsFramework } from "core/tools/systemMessageTools/types";
import { findLast, findLastIndex } from "core/util/findLast";
import {
  normalizeToMessageParts,
  renderChatMessage,
  renderContextItems,
  renderContextItemsWithStatus,
} from "core/util/messageContent";
import { stripAnsi } from "core/util/ansi";
import { placeRules, withLaterRules } from "./placeRules";
import { toolCallStateToContextItems } from "../../pages/gui/ToolCallDiv/utils";

// Helper function to render context items and append status information

interface MessageWithContextItems {
  ctxItems: ContextItemWithId[];
  message: ChatMessage;
}
/**
 * How much of the reasoning before a tool call goes along with the later steps of the same turn, in
 * characters from its end, where the conclusions are. Always cut the same way, so the start of the
 * request does not change from step to step.
 */
export const REASONING_CHARS = 1200;
/** How the record begins that takes the place of an older conversation (see taskExecution). */
export const RECORD_START =
  "The older part of this conversation was replaced by this record, which the extension keeps.";
/** Of steps whose results were taken out as well: the conclusion. */
export const OLD_REASONING_CHARS = 240;

function shortReasoning(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const cut = t.slice(-max);
  return `…${cut.slice(cut.search(/\s/) + 1)}`;
}

export function constructMessages(
  history: ChatHistoryItem[],
  baseSystemMessage: string | undefined,
  availableRules: RuleWithSource[],
  rulePolicies: RulePolicies,
  useSystemToolsFramework?: SystemMessageToolsFramework,
  /** Tool-call id -> text sent instead of that call's output (superseded reads). */
  stubbedToolOutputs?: ReadonlyMap<string, string>,
  /**
   * A local server: the model's reasoning is ours to shorten (no signed blocks), and what was sent
   * before should stay as it was, because processing it again takes long.
   */
  localReasoning = false,
  /** Reasoning before this place in the history is kept much shorter. */
  recentFrom = 0,
  /** The template of the model keeps the reasoning of earlier turns, so it stays in the request. */
  keepsReasoning = false,
): {
  messages: ChatMessage[];
  appliedRules: RuleMetadata[];
  appliedRuleIndex: number;
} {
  // Find the most recent conversation summary and filter history accordingly
  let summaryContent = "";
  let filteredHistory = history;

  for (let i = history.length - 1; i >= 0; i--) {
    const summary = history[i].conversationSummary;
    if (summary) {
      summaryContent = summary;
      // Only include messages that come AFTER the message with the summary
      filteredHistory = history.slice(i + 1);
      break;
    }
  }

  const historyCopy = [...filteredHistory];
  const skipped = history.length - historyCopy.length;
  const reasoningChars = (at: number) =>
    at + skipped < recentFrom ? OLD_REASONING_CHARS : REASONING_CHARS;

  const msgs: MessageWithContextItems[] = [];
  let appliedRuleIndex = -1;
  let index = -1;
  const turnStart = findLastIndex(
    historyCopy,
    (h) => h.message.role === "user",
  );
  for (const item of historyCopy) {
    index++;
    if (
      item.message.role === "system" ||
      item.message.role === "tool" ||
      chatMessageIsEmpty(item.message)
    ) {
      // Tool messages will be re-inserted
      continue;
    }

    if (item.message.role === "user") {
      appliedRuleIndex = index;
      // Gather context items for user messages
      let content = normalizeToMessageParts(item.message);

      const ctxItemParts = item.contextItems
        .map((ctxItem) => {
          return {
            type: "text",
            text: `${ctxItem.content}\n`,
          } as TextMessagePart;
        })
        .filter((part) => !!part.text.trim());

      content = [...ctxItemParts, ...content];
      msgs.push({
        ctxItems: item.contextItems,
        message: {
          ...item.message,
          content,
        },
      });
    } else if (item.message.role === "thinking") {
      if (localReasoning) {
        // of earlier turns only the answer counts, as in the chat templates of reasoning models
        if (keepsReasoning || index > turnStart)
          msgs.push({
            ctxItems: [],
            message: {
              ...item.message,
              content: shortReasoning(
                renderChatMessage(item.message),
                reasoningChars(index),
              ),
            },
          });
        continue;
      }
      msgs.push({
        ctxItems: item.contextItems,
        message: item.message,
      });
    } else if (item.message.role === "assistant") {
      // When using system message tools, convert tool calls/states to text content
      if (item.toolCallStates?.length && useSystemToolsFramework) {
        const { userMessage, assistantMessage } =
          convertToolCallStatesToSystemCallsAndOutput(
            item.message,
            (item.toolCallStates ?? []).map((st) => {
              const stub = stubbedToolOutputs?.get(st.toolCall.id ?? "");
              return stub
                ? {
                    ...st,
                    output: [
                      { name: "Omitted", description: "", content: stub },
                    ],
                  }
                : st;
            }),
            useSystemToolsFramework,
          );
        msgs.push({
          message: assistantMessage,
          ctxItems: [],
        });
        msgs.push({
          message: userMessage,
          ctxItems: [],
        });
        continue;
      }

      if (
        localReasoning &&
        item.reasoning?.text &&
        (keepsReasoning || index > turnStart)
      )
        msgs.push({
          ctxItems: [],
          message: {
            role: "thinking",
            content: shortReasoning(item.reasoning.text, reasoningChars(index)),
          },
        });
      msgs.push({
        ctxItems: item.contextItems,
        message: item.message,
      });

      // Add a tool message for each tool call
      if (item.toolCallStates?.length) {
        // If the assistant message has tool calls, we need to insert tool messages
        for (const toolCallState of item.toolCallStates) {
          const { output, status, toolCall } = toolCallState;
          let content: string = NO_TOOL_CALL_OUTPUT_MESSAGE;

          if (status === "canceled") {
            content = CANCELLED_TOOL_CALL_MESSAGE;
          } else if (output) {
            // colours are for the chat; the model would pay for them and read past them
            content = stripAnsi(
              toolCall.function?.name == BuiltInToolNames.RunTerminalCommand
                ? // Add status for tools containing detailed status outcomes per context item
                  renderContextItemsWithStatus(output)
                : renderContextItems(output),
            );
          } else if (toolCallState.status === "errored") {
            content = ERRORED_TOOL_CALL_OUTPUT_MESSAGE;
          } else if (status === "calling") {
            // the user wrote before it ended: not the same as a call that returned nothing
            content = "Still running: there is no result yet.";
          }

          // Superseded reads: same message, shorter content (pairing is unchanged).
          const stub = stubbedToolOutputs?.get(toolCall.id ?? "");
          if (stub && status === "done") {
            content = stub;
          }

          msgs.push({
            ctxItems: toolCallStateToContextItems(toolCallState),
            message: {
              role: "tool",
              content,
              toolCallId: toolCall.id!,
            },
          });
        }
      } else if (item.toolCallStates && item.toolCallStates.length > 0) {
        // This case indicates a potential mismatch - we have tool call states but no message.toolCalls
        console.error(
          "ERROR constructMessages: Assistant message has toolCallStates but no message.toolCalls:",
          {
            toolCallStates: item.toolCallStates.length,
            toolCallIds: item.toolCallStates.map((s) => s.toolCallId),
            messageContent:
              typeof item.message.content === "string"
                ? item.message.content?.substring(0, 50) + "..."
                : "Non-string content",
          },
        );
      }
    }
  }

  // Some rules only apply to the last user or tool message
  const lastUserOrToolMsg = findLast(
    msgs,
    (item) => item.message.role === "user" || item.message.role === "tool",
  )?.message as UserChatMessage | ToolResultChatMessage;

  // Some rules apply to all context items since the last user message, inclusiv
  const lastUserMsgIndex = findLastIndex(
    msgs,
    (item) => item.message.role === "user",
  );
  const itemsBackToLastUserMessage = msgs
    .slice(lastUserMsgIndex, msgs.length)
    .filter(
      (item) => item.message.role === "tool" || item.message.role === "user",
    );
  const rulesContextItems = itemsBackToLastUserMessage
    .map((item) => item.ctxItems)
    .flat();

  const placed = localReasoning
    ? placeRules(
        msgs,
        history
          .slice(0, skipped)
          .flatMap((h) => [
            ...(h.contextItems ?? []),
            ...(h.toolCallStates ?? []).flatMap(toolCallStateToContextItems),
          ]),
        availableRules,
        rulePolicies,
      )
    : undefined;
  for (const [i, rules] of placed?.later ?? [])
    msgs[i] = { ...msgs[i], message: withLaterRules(msgs[i].message, rules) };
  const { systemMessage, appliedRules } = placed
    ? {
        ...withRules(baseSystemMessage, placed.system),
        appliedRules: withRules("", [
          ...placed.system,
          ...[...placed.later.values()].flat(),
        ]).appliedRules,
      }
    : getSystemMessageWithRules({
        baseSystemMessage,
        availableRules,
        userMessage: lastUserOrToolMsg,
        contextItems: rulesContextItems,
        rulePolicies,
      });

  // Append conversation summary to system message if it exists
  let finalSystemMessage = systemMessage;
  // The record of a task goes where the conversation was: the system message stays the same, so
  // the server does not have to process it and the tools again.
  const recorded = summaryContent.startsWith(RECORD_START);
  if (summaryContent && !recorded) {
    finalSystemMessage = systemMessage
      ? `${systemMessage}\n\nPrevious conversation summary:\n\n ${summaryContent}`
      : `Previous conversation summary:\n\n ${summaryContent}`;
  }

  if (finalSystemMessage.trim()) {
    msgs.unshift({
      ctxItems: [],
      message: {
        role: "system",
        content: finalSystemMessage,
      },
    });
  }

  // After compaction the kept history can start with an assistant step; many chat
  // templates (e.g. Gemma) require a user turn first.
  if (summaryContent) {
    const firstIdx = msgs.findIndex((m) => m.message.role !== "system");
    const first = msgs[firstIdx]?.message;
    if (recorded) {
      const next = first?.role === "user" ? first : undefined;
      msgs.splice(firstIdx < 0 ? msgs.length : firstIdx, next ? 1 : 0, {
        ctxItems: next ? msgs[firstIdx].ctxItems : [],
        message: {
          role: "user",
          content:
            typeof next?.content === "string" || !next
              ? `${summaryContent}\n\n${next ? `THE USER SAYS NOW:\n${next.content}` : "Continue the task."}`
              : [
                  { type: "text", text: `${summaryContent}\n\n` },
                  ...next.content,
                ],
        },
      });
    } else if (firstIdx !== -1 && msgs[firstIdx].message.role !== "user") {
      msgs.splice(firstIdx, 0, {
        ctxItems: [],
        message: {
          role: "user",
          content:
            "Continue the task. Earlier work is summarized in the system message.",
        },
      });
    }
  }

  const messages = msgs.map((m) => m.message);
  return {
    messages,
    appliedRules,
    appliedRuleIndex,
  };
}
