import type { ILLM } from "..";
import { isLocalServer } from "./unloadModel";

/** What a chat server can do that has to be asked for, and how that is known. */
export interface ServerSupport {
  /** Several tool calls in one answer. */
  severalCalls: {
    on: boolean;
    /** `config`: the user has set it. `template`: the server says the model's template has them. */
    from: "config" | "template" | "no answer" | "not a local server";
  };
  /** A limit of thinking per request, which the server keeps while it samples (llama.cpp). */
  thinkingBudget: boolean;
}

type Asked = Pick<ILLM, "apiBase" | "apiKey" | "model" | "requestOptions">;

/** Answers of the servers. One that did not answer, or has the model not loaded yet, is asked again. */
const known = new Map<string, { calls: boolean }>();

/**
 * llama.cpp allows one tool call per answer unless a request asks for more, and tells in `/props`
 * whether the template of the model can write several. What the user has set under
 * `requestOptions.extraBodyProperties` is sent as it is and wins.
 */
export async function serverSupport(llm: Asked): Promise<ServerSupport> {
  const extra = llm.requestOptions?.extraBodyProperties ?? {};
  const set = extra.parallel_tool_calls;
  const local = isLocalServer(llm.apiBase);
  const props = local ? await askProps(llm) : undefined;
  return {
    severalCalls:
      typeof set === "boolean"
        ? { on: set, from: "config" }
        : !local
          ? { on: false, from: "not a local server" }
          : props
            ? { on: props.calls, from: "template" }
            : { on: false, from: "no answer" },
    thinkingBudget:
      !!props &&
      extra.thinking_budget_tokens === undefined &&
      extra.reasoning_budget_tokens === undefined,
  };
}

async function askProps(llm: Asked): Promise<{ calls: boolean } | undefined> {
  const base = llm.apiBase!.replace(/\/+$/, "").replace(/\/v1$/, "");
  const key = `${base} ${llm.model}`;
  const before = known.get(key);
  if (before) return before;
  try {
    // a router answers for the model that is named, and must not load it for a question
    const res = await fetch(
      `${base}/props?model=${encodeURIComponent(llm.model)}&autoload=false`,
      {
        headers: llm.apiKey ? { Authorization: `Bearer ${llm.apiKey}` } : {},
        signal: AbortSignal.timeout(2000),
      },
    );
    if (!res.ok) return undefined;
    const caps = ((await res.json()) as any)?.chat_template_caps;
    if (!caps || typeof caps !== "object") return undefined;
    const answer = { calls: caps.supports_parallel_tool_calls === true };
    known.set(key, answer);
    return answer;
  } catch {
    return undefined;
  }
}

/** For tests. */
export const forgetServers = () => known.clear();
