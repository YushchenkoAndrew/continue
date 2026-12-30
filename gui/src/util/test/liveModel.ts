/**
 * The real local model for the opt-in live tests: the entry of the user's own config.yaml, called
 * through the extension's own provider class. It never falls back to another model.
 *
 *   LIVE=1                  run them (against Qwen4)
 *   LIVE_MODEL=<text>       another model of the config, by its name or model id
 *   LIVE_CONFIG=<file>      another config than ~/.continue/config.yaml
 *   LLAMA_URL=<url>         another server than the config's
 *   BUDGET=<json>           another `contextBudget`, to compare: {"off":["masking","compaction"]}
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse } from "yaml";

import { takesNoteAfterResults } from "core/llm/noteTemplate";
import { findRouterModel, RouterModel } from "core/llm/unloadModel";
import type { ModelStream } from "./replayHarness";
import { makeLlm } from "./wireModel";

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
  /** As configured: decides when old results are shortened. */
  contextLength?: number;
  stream: ModelStream;
  /** Asked of the server itself, as the extension does (see core/llm/noteTemplate.ts). */
  takesNote(reasoning: boolean): Promise<boolean>;
}

async function listedModels(apiBase?: string): Promise<RouterModel[]> {
  try {
    const list = await (
      await fetch(`${apiBase?.replace(/\/$/, "")}/models`)
    ).json();
    return list.data ?? [];
  } catch {
    return [];
  }
}

export async function liveModel(): Promise<LiveModel> {
  const file =
    process.env.LIVE_CONFIG ?? path.join(os.homedir(), ".continue/config.yaml");
  const models: Entry[] = (
    parse(fs.readFileSync(file, "utf8")).models ?? []
  ).filter((m: Entry) => m?.model && (!m.roles || m.roles.includes("chat")));
  const found = models.filter((m) => matches(`${m.name} ${m.model}`));
  // the entry that thinks is the one the work is done with
  const entry = found.find((m) => !wanted && /think/i.test(m.name)) ?? found[0];
  if (!entry)
    throw new Error(
      `No ${wanted ?? "Qwen4"} model in ${file}. Nothing was run, and no other model was used instead. Chat models there: ${models.map((m) => `${m.name} (${m.model})`).join(", ") || "none"}. Name one with LIVE_MODEL to test that one.`,
    );
  const apiBase = process.env.LLAMA_URL ?? entry.apiBase;

  // what the server really has, under its own name for it
  const listed = await listedModels(apiBase);
  const offered = findRouterModel(listed, entry.model);
  if (listed.length > 0 && !offered)
    throw new Error(
      `The server does not offer ${entry.model}. It has: ${listed.map((m) => m.id).join(", ")}`,
    );
  const served = !offered
    ? ", the server lists no models"
    : offered.id === entry.model
      ? ", offered by the server"
      : `, listed by the server as ${offered.id}`;
  const others = found.filter((m) => m !== entry).map((m) => m.name);

  const { contextLength, ...completionOptions } =
    entry.defaultCompletionOptions ?? {};
  const llm = makeLlm(entry.provider, {
    title: entry.name,
    model: entry.model,
    apiBase,
    apiKey: entry.apiKey,
    contextLength,
    requestOptions: entry.requestOptions,
    capabilities: { tools: true },
    completionOptions: { ...completionOptions, model: entry.model } as any,
  });
  return {
    label: `${entry.name} (${entry.model}${served})${others.length ? `; ${wanted ? "LIVE_MODEL also fits" : "not used:"} ${others.join(", ")}` : ""}`,
    contextLength,
    takesNote: (reasoning) => takesNoteAfterResults(llm, reasoning),
    stream: async function* (messages, options) {
      for await (const chunk of llm.streamChat(
        messages,
        new AbortController().signal,
        options,
        { precompiled: true }, // fitted already, as in the extension
      ))
        yield [chunk];
    },
  };
}
