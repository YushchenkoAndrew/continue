import type { ILLM } from "..";

const LOCAL_HOST =
  /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|[^.]+\.local)$/i;

/** A server on this machine or in the local network, as opposed to a hosted service. */
export function isLocalServer(apiBase: string | undefined): boolean {
  try {
    return LOCAL_HOST.test(new URL(apiBase ?? "").hostname);
  } catch {
    return false;
  }
}

export type RouterModel = {
  id?: string;
  aliases?: string[];
  alias?: string;
  status?: string | { value?: string };
};

function statusOf(m: RouterModel | undefined): string | undefined {
  const s = m?.status;
  return typeof s === "string" ? s : s?.value;
}

const norm = (v: string | undefined) =>
  (v ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Continue's `model` is the preset alias (qwen3.5:9b) while the router lists the preset
 * name (qwen3.5-9b): match exactly, by alias, then by the name without punctuation.
 */
export function findRouterModel(
  models: RouterModel[],
  model: string,
): RouterModel | undefined {
  return (
    models.find(
      (m) => m.id === model || m.alias === model || m.aliases?.includes(model),
    ) ?? models.find((m) => norm(m.id) === norm(model))
  );
}

/** Identifies a model on a local server independently of how the config spells it. */
export function localModelKey(llm: ILLM): string | undefined {
  if (!llm.apiBase || !llm.model) return undefined;
  try {
    const origin = new URL(llm.apiBase);
    return LOCAL_HOST.test(origin.hostname)
      ? `${origin.origin}|${norm(llm.model)}`
      : undefined;
  } catch {
    return undefined;
  }
}

async function listModels(
  base: string,
  timeoutMs = 3000,
): Promise<RouterModel[] | undefined> {
  try {
    const res = await fetch(`${base}/models`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { data?: RouterModel[] };
    return Array.isArray(body.data) ? body.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a local llama.cpp router says about this model ("loaded", "loading", "unloaded",
 * "sleeping", ...). One GET that does not load anything. Undefined for other servers and hosts.
 */
export async function routerModelStatus(
  llm: Pick<ILLM, "apiBase" | "model">,
): Promise<string | undefined> {
  if (!llm.apiBase || !llm.model) return undefined;
  let origin: URL;
  try {
    origin = new URL(llm.apiBase);
  } catch {
    return undefined;
  }
  if (!LOCAL_HOST.test(origin.hostname)) return undefined;
  const models = await listModels(origin.origin);
  return models ? statusOf(findRouterModel(models, llm.model)) : undefined;
}

/**
 * Best effort: when moving from one model to another on a local llama.cpp router,
 * unload the previous one first so the next model can use the freed VRAM instead of
 * the leftovers. Does nothing for other servers, other hosts, or the same model.
 * Returns true when a model was unloaded.
 */
export async function unloadRouterModel(
  from: ILLM,
  to: ILLM,
): Promise<boolean> {
  if (!from.apiBase || (from.model === to.model && from.apiBase === to.apiBase))
    return false;
  let origin: URL;
  try {
    origin = new URL(from.apiBase);
  } catch {
    return false;
  }
  if (!LOCAL_HOST.test(origin.hostname)) return false;
  const base = origin.origin;

  const models = await listModels(base);
  if (!models) return false; // not a llama.cpp router
  const entry = findRouterModel(models, from.model);
  if (entry && statusOf(entry) !== "loaded") return false;

  try {
    const res = await fetch(`${base}/models/unload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: entry?.id ?? from.model }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return false;
  } catch {
    return false;
  }

  // The unload finishes asynchronously: wait until the router reports it gone.
  for (let i = 0; i < 40; i++) {
    const now = await listModels(base);
    const s = statusOf(now?.find((m) => m.id === (entry?.id ?? from.model)));
    if (!now || !s || s === "unloaded") return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return true;
}

export type ShutdownUnloadResult =
  "unloaded" | "not-local-router" | "not-loaded" | "busy" | "failed";

async function slotsBusy(
  base: string,
  id: string,
  timeoutMs: number,
): Promise<boolean> {
  try {
    const res = await fetch(`${base}/slots?model=${encodeURIComponent(id)}`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false; // slots not exposed: nothing to go by
    const slots = (await res.json()) as unknown;
    return Array.isArray(slots) && slots.some((s) => s?.is_processing === true);
  } catch {
    return false;
  }
}

/**
 * Unloads one model from a local llama.cpp router when the extension shuts down. Unlike
 * unloadRouterModel it never waits for the unload to finish (the router completes it by itself)
 * and stays inside `deadline` (ms since epoch). It leaves the model alone when it is not loaded,
 * and when a slot of it is still generating after our own requests were cancelled (another
 * client is using it). The server process is never touched.
 */
export async function unloadModelOnShutdown(
  llm: ILLM,
  deadline: number,
): Promise<ShutdownUnloadResult> {
  const key = localModelKey(llm);
  if (!key || !llm.apiBase) return "not-local-router";
  const base = new URL(llm.apiBase).origin;
  const left = () => Math.max(0, deadline - Date.now());

  const models = await listModels(base, Math.min(1500, left()));
  if (!models) return "not-local-router";
  const entry = findRouterModel(models, llm.model);
  const status = statusOf(entry);
  if (!entry?.id || (status !== "loaded" && status !== "loading"))
    return "not-loaded";

  if (await slotsBusy(base, entry.id, Math.min(800, left()))) {
    // our own aborted requests need a moment to free their slot
    await new Promise((r) => setTimeout(r, Math.min(300, left())));
    if (await slotsBusy(base, entry.id, Math.min(800, left()))) return "busy";
  }
  if (left() <= 0) return "failed";

  try {
    const res = await fetch(`${base}/models/unload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: entry.id }),
      signal: AbortSignal.timeout(left()),
    });
    return res.ok ? "unloaded" : "failed";
  } catch {
    return "failed";
  }
}
