/**
 * The real local model for the opt-in live tests: the entry of the user's own config.yaml, called
 * through the extension's own provider class. It never falls back to another model.
 *
 *   LIVE=1                  run them (against Qwen4)
 *   LIVE_MODEL=<text>       another model of the config, by its name or model id
 *   LIVE_CONFIG=<file>      another config than ~/.continue/config.yaml
 *   LLAMA_URL=<url>         another server than the config's
 */
import { llmFromProviderAndOptions } from "core/llm/llms";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse } from "yaml";

import type { ModelStream } from "./replayHarness";

export const live = !!process.env.LIVE || !!process.env.LIVE_MODEL;
const wanted = process.env.LIVE_MODEL;
const matches = (text: string) =>
  wanted
    ? text.toLowerCase().includes(wanted.toLowerCase())
    : /qwen[\s_.:-]*4/i.test(text);

interface Entry {
  name: string;
  provider: string;
  model: string;
  apiBase?: string;
  apiKey?: string;
  roles?: string[];
  capabilities?: string[];
  requestOptions?: any;
  defaultCompletionOptions?: { contextLength?: number; [k: string]: unknown };
}

export interface LiveModel {
  label: string;
  stream: ModelStream;
}

export async function liveModel(): Promise<LiveModel> {
  const file =
    process.env.LIVE_CONFIG ?? path.join(os.homedir(), ".continue/config.yaml");
  const models: Entry[] = (
    parse(fs.readFileSync(file, "utf8")).models ?? []
  ).filter((m: Entry) => m?.model && (!m.roles || m.roles.includes("chat")));
  const entry = models.find((m) => matches(`${m.name} ${m.model}`));
  if (!entry)
    throw new Error(
      `No ${wanted ?? "Qwen4"} model in ${file}. Nothing was run, and no other model was used instead. Chat models there: ${models.map((m) => `${m.name} (${m.model})`).join(", ") || "none"}. Name one with LIVE_MODEL to test that one.`,
    );
  const apiBase = process.env.LLAMA_URL ?? entry.apiBase;

  // what the server really has: a router may answer for a name it maps to something else
  let served = "";
  try {
    const list: any = await (
      await fetch(`${apiBase?.replace(/\/$/, "")}/models`)
    ).json();
    const ids: string[] = (list.data ?? []).map((m: any) => String(m.id));
    if (ids.length > 0 && !ids.includes(entry.model))
      throw new Error(
        `The server does not offer ${entry.model}. It has: ${ids.join(", ")}`,
      );
    served = ids.length > 0 ? ", offered by the server" : "";
  } catch (e) {
    if (e instanceof Error && /does not offer/.test(e.message)) throw e;
    served = ", the server lists no models";
  }

  const { contextLength, ...completionOptions } =
    entry.defaultCompletionOptions ?? {};
  // the OpenAI client looks for a browser when it is made, and the GUI tests have one
  const browser = globalThis.window;
  let llm: ReturnType<typeof llmFromProviderAndOptions>;
  try {
    (globalThis as any).window = undefined;
    llm = llmFromProviderAndOptions(entry.provider, {
      title: entry.name,
      model: entry.model,
      apiBase,
      apiKey: entry.apiKey,
      contextLength,
      requestOptions: entry.requestOptions,
      capabilities: { tools: true },
      completionOptions: { ...completionOptions, model: entry.model } as any,
    });
  } finally {
    globalThis.window = browser;
  }
  return {
    label: `${entry.name} (${entry.model}${served})`,
    stream: async function* (messages, options) {
      for await (const chunk of llm.streamChat(
        messages,
        new AbortController().signal,
        options,
      ))
        yield [chunk];
    },
  };
}
