import type { ILLM } from "..";
import { isLocalServer } from "./unloadModel";

const USER = "note-check-request";
const THOUGHT = "note-check-reasoning";
const RESULT = "note-check-result";
const NOTE = "note-check-state";

/** Answers of the servers; a server that did not answer is asked again. */
const known = new Map<string, boolean>();

/**
 * Whether the chat template of a model takes a user message right after a tool result and leaves the
 * rest as it is. Some refuse that order, and some drop the reasoning of all earlier steps once a user
 * message follows (Qwen3.5), which matters only if the request carries any.
 *
 * llama.cpp writes such a request out with the template of the model itself (`/apply-template`).
 * Nothing is generated. Another server does not know the address, and the answer is no.
 */
export async function takesNoteAfterResults(
  llm: Pick<ILLM, "apiBase" | "apiKey" | "model" | "requestOptions">,
  reasoning: boolean,
): Promise<boolean> {
  if (!llm.apiBase || !isLocalServer(llm.apiBase)) return false;
  const base = llm.apiBase.replace(/\/+$/, "").replace(/\/v1$/, "");
  const kwargs =
    llm.requestOptions?.extraBodyProperties?.chat_template_kwargs ?? undefined;
  const key = JSON.stringify([base, llm.model, reasoning, kwargs]);
  const before = known.get(key);
  if (before !== undefined) return before;

  let text: string;
  try {
    const res = await fetch(`${base}/apply-template`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(llm.apiKey ? { Authorization: `Bearer ${llm.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: llm.model,
        messages: [
          { role: "user", content: USER },
          {
            role: "assistant",
            content: "",
            ...(reasoning ? { reasoning_content: THOUGHT } : {}),
            tool_calls: [
              {
                id: "check0001",
                type: "function",
                function: { name: "check", arguments: '{"a":"b"}' },
              },
            ],
          },
          { role: "tool", tool_call_id: "check0001", content: RESULT },
          { role: "user", content: NOTE },
        ],
        ...(kwargs ? { chat_template_kwargs: kwargs } : {}),
      }),
      signal: AbortSignal.timeout(5000),
    });
    // the template raised an error, or the address does not exist
    if (!res.ok) {
      if (res.status !== 503) known.set(key, false);
      return false;
    }
    text = String(((await res.json()) as { prompt?: unknown }).prompt ?? "");
  } catch {
    return false;
  }
  const parts = [USER, ...(reasoning ? [THOUGHT] : []), RESULT, NOTE];
  const at = parts.map((part) => text.indexOf(part));
  const good = at.every((p, i) => p >= 0 && (i === 0 || p > at[i - 1]));
  known.set(key, good);
  return good;
}

/** For tests. */
export const forgetTemplates = () => known.clear();
