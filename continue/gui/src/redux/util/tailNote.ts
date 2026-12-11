import { ChatMessage, MessagePart } from "core";

const FROM_SYSTEM = "System note (not from the user): ";
const FROM_SYSTEM_TOOL = "System note (not part of the tool output): ";

/**
 * Appends a per-step instruction to the end of the request, inside the last user or tool message.
 *
 * Such notes change from one agent step to the next. In the system message they would change the
 * start of the prompt and force llama.cpp to process the whole conversation again; at the end of
 * the request only the new tail is processed. The notes exist only in the request: history is
 * not modified, so nothing here is saved or shown in the chat.
 */
export function appendTailNote(
  messages: ChatMessage[],
  note: string,
): ChatMessage[] {
  const text = note.trim();
  const last = messages[messages.length - 1];
  if (!text || !last) {
    return messages;
  }
  const head = messages.slice(0, -1);

  if (last.role === "tool") {
    return [
      ...head,
      { ...last, content: `${last.content}\n\n${FROM_SYSTEM_TOOL}${text}` },
    ];
  }

  if (last.role === "user") {
    const addition = `\n\n${FROM_SYSTEM}${text}`;
    if (typeof last.content === "string") {
      return [...head, { ...last, content: last.content + addition }];
    }
    const parts: MessagePart[] = [...last.content];
    const at = parts.map((p) => p.type).lastIndexOf("text");
    if (at >= 0) {
      const part = parts[at];
      parts[at] = {
        ...part,
        text: `${(part as { text?: string }).text ?? ""}${addition}`,
      } as MessagePart;
    } else {
      parts.push({ type: "text", text: addition.trim() });
    }
    return [...head, { ...last, content: parts }];
  }

  // The request does not end on a user or tool message; add the note as one.
  return [...messages, { role: "user", content: `${FROM_SYSTEM}${text}` }];
}
