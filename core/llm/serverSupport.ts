import type { ILLM } from "..";
import { estimateTokens } from "../util/tokenEstimate";
import { SAMPLE } from "./tokenSample";
import { findRouterModel, isLocalServer } from "./unloadModel";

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
  /** The context as the server has it; missing where it does not say. */
  context?: ServerContext;
  /** Tokens a request can really have: the smaller one of what is configured and what is there. */
  contextLength?: number;
  /** `contextLength` of the config, if it is set. */
  configured?: number;
  /** Counted by the server's tokenizer for a fixed text, divided by the estimate for it. */
  textFactor?: number;
}

export interface ServerContext {
  /** For one conversation: one slot, not all of them together. */
  tokens: number;
  /** `arguments`: the model is not loaded yet; this is what the router will start it with. */
  from: "running" | "arguments";
  slots?: number;
  build?: string;
  /** Only what the server was started with and says; nothing of it is changed by the extension. */
  flags?: Record<string, string>;
}

type Asked = Pick<ILLM, "apiBase" | "apiKey" | "model" | "requestOptions"> & {
  /** What the config says, before anything was limited. */
  configuredContext?: number;
};

interface Props {
  calls: boolean;
  /** The server knows templates and what they can do (llama.cpp). */
  template: boolean;
  context?: ServerContext;
  textFactor?: number;
}
/**
 * Answers of the servers. One that did not answer, or has the model not loaded yet, is asked again;
 * so is one that answered a while ago, for it can have been started anew with another context.
 */
const known = new Map<string, { at: number; props: Props }>();
const HOLDS_MS = 60_000;
/** The tokenizer belongs to the model and not to how the server was started. */
const factors = new Map<string, number>();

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
          : props?.template
            ? { on: props.calls, from: "template" }
            : { on: false, from: "no answer" },
    thinkingBudget:
      !!props?.template &&
      extra.thinking_budget_tokens === undefined &&
      extra.reasoning_budget_tokens === undefined,
    ...(props?.context && {
      context: props.context,
      contextLength: Math.min(
        props.context.tokens,
        llm.configuredContext ?? props.context.tokens,
      ),
    }),
    ...(llm.configuredContext && { configured: llm.configuredContext }),
    ...(props?.textFactor && { textFactor: props.textFactor }),
  };
}

const positive = (n: unknown): number | undefined =>
  typeof n === "number" && n > 0 ? n : undefined;

async function askProps(llm: Asked): Promise<Props | undefined> {
  const base = llm.apiBase!.replace(/\/+$/, "").replace(/\/v1$/, "");
  const key = `${base} ${llm.model}`;
  const before = known.get(key);
  if (before && Date.now() - before.at < HOLDS_MS) return before.props;
  const headers: Record<string, string> = llm.apiKey
    ? { Authorization: `Bearer ${llm.apiKey}` }
    : {};
  const get = async (path: string): Promise<any> => {
    const res = await fetch(`${base}${path}`, {
      headers,
      signal: AbortSignal.timeout(2000),
    });
    return res.ok ? res.json() : undefined;
  };
  try {
    // a router answers for the model that is named, and must not load it for a question
    const j = await get(
      `/props?model=${encodeURIComponent(llm.model)}&autoload=false`,
    );
    const caps = j?.chat_template_caps;
    const template = !!caps && typeof caps === "object";
    const tokens = positive(j?.default_generation_settings?.n_ctx);
    if (!template && !tokens) {
      // not loaded: a router says with which arguments it will start it
      const context = await fromArguments(llm.model, get);
      return context?.tokens
        ? { calls: false, template: false, context }
        : undefined;
    }
    const props: Props = {
      calls: caps?.supports_parallel_tool_calls === true,
      template,
      ...(tokens && {
        context: {
          tokens,
          from: "running",
          slots: positive(j.total_slots),
          ...(typeof j.build_info === "string" && {
            build: j.build_info.slice(0, 40),
          }),
          flags: (await fromArguments(llm.model, get))?.flags,
        },
      }),
      textFactor: tokens
        ? await countedFactor(key, `${base}/tokenize`, llm.model, headers)
        : undefined,
    };
    known.set(key, { at: Date.now(), props });
    return props;
  } catch {
    return undefined;
  }
}

/** Options that say how much is remembered and at what price; their values are no secrets. */
const TOLD: Record<string, string> = {
  "--ctx-size": "ctx-size",
  "-c": "ctx-size",
  "--parallel": "parallel",
  "-np": "parallel",
  "--cache-type-k": "cache-type-k",
  "-ctk": "cache-type-k",
  "--cache-type-v": "cache-type-v",
  "-ctv": "cache-type-v",
  "--flash-attn": "flash-attn",
  "-fa": "flash-attn",
  "--rope-scaling": "rope-scaling",
  "--cache-ram": "cache-ram",
  "-cram": "cache-ram",
  "--ctx-checkpoints": "ctx-checkpoints",
  "-ctxcp": "ctx-checkpoints",
  "--checkpoint-min-step": "checkpoint-min-step",
  "--cache-reuse": "cache-reuse",
  "--ubatch-size": "ubatch-size",
  "-ub": "ubatch-size",
  "--reasoning-format": "reasoning-format",
};

async function fromArguments(
  model: string,
  get: (path: string) => Promise<any>,
): Promise<ServerContext | undefined> {
  const list = (await get("/models").catch(() => undefined))?.data;
  if (!Array.isArray(list)) return undefined;
  const args = (findRouterModel(list, model) as any)?.status?.args;
  if (!Array.isArray(args)) return undefined;
  const flags: Record<string, string> = {};
  args.forEach((a, i) => {
    const name = TOLD[String(a)];
    const value = String(args[i + 1] ?? "");
    if (name && /^[\w.,-]{1,20}$/.test(value)) flags[name] = value;
  });
  // one conversation has its share of the whole
  const slots = Math.max(1, Number(flags.parallel) || 1);
  const tokens = Math.floor(Number(flags["ctx-size"]) / slots);
  return tokens > 0
    ? { tokens, from: "arguments", slots, flags }
    : Object.keys(flags).length > 0
      ? { tokens: 0, from: "arguments", flags }
      : undefined;
}

/** One question per model, with a text that is not from the project. */
async function countedFactor(
  key: string,
  url: string,
  model: string,
  headers: Record<string, string>,
): Promise<number | undefined> {
  const before = factors.get(key);
  if (before) return before;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ model, content: SAMPLE }),
      signal: AbortSignal.timeout(2000),
    });
    const counted = ((await res.json()) as any)?.tokens?.length;
    const factor = counted / estimateTokens(SAMPLE);
    if (!(factor > 0.5 && factor < 2)) return undefined;
    factors.set(key, Math.round(factor * 1000) / 1000);
    return factors.get(key);
  } catch {
    return undefined; // the estimate it is
  }
}

/** For tests. */
export const forgetServers = () => {
  known.clear();
  factors.clear();
};
