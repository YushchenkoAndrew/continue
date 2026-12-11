import { ChatHistoryItem } from "core";
import { BuiltInToolNames } from "core/tools/builtIn";
import { editedPaths } from "core/util/compactionLedger";

/**
 * Finds file reads whose content the model no longer needs in its context, because the same
 * lines were read again later or the file was edited afterwards. Only these two cases are
 * treated as superseded; nothing is dropped because of age or size.
 *
 * Pure and deterministic: it reads the chat history and calls no model.
 */

const READ_TOOLS = new Set<string>([
  BuiltInToolNames.ReadFile,
  BuiltInToolNames.ReadFileRange,
]);
const CHARS_PER_TOKEN = 3.2;
/** A batch is applied once this share of the context would be freed... */
const BATCH_SHARE = 0.1;
/** ...but never for less than this many tokens. */
const BATCH_MIN_TOKENS = 1500;

export interface Stub {
  text: string;
  /** Size of the content the stub replaces. */
  chars: number;
}

interface ReadEvent {
  kind: "read";
  /** Position of the history item (assistant step) that made the call. */
  item: number;
  id: string;
  tool: string;
  path: string;
  uri: string;
  first: number;
  last: number;
  chars: number;
}
interface EditEvent {
  kind: "edit";
  item: number;
  paths: string[];
}

function normalizePath(p: string): string {
  return p
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "");
}

function safeDecode(uri: string): string {
  try {
    return decodeURIComponent(uri).replace(/\\/g, "/");
  } catch {
    return uri.replace(/\\/g, "/");
  }
}

function isSameFile(uri: string, path: string): boolean {
  const p = normalizePath(path);
  if (!p) return false;
  const u = safeDecode(uri);
  return p.startsWith("/") ? u.endsWith(p) : u.endsWith(`/${p}`);
}

/**
 * The window a read actually returned, taken from its result (the read budget can shorten what
 * was requested). Anything that does not look exactly like a read result is ignored.
 */
function asReadEvent(
  itemIndex: number,
  id: string,
  tool: string,
  output: {
    description?: string;
    content?: string;
    uri?: { type: string; value: string };
  }[],
): ReadEvent | undefined {
  if (output.length !== 1) return undefined;
  const item = output[0];
  const uri = item.uri?.type === "file" ? item.uri.value : undefined;
  const m = (item.description ?? "").match(/^(.*)\(lines (\d+)-(\d+)\)\s*$/);
  if (!uri || !m) return undefined;
  const first = Number(m[2]);
  const last = Number(m[3]);
  if (!(first >= 1 && last >= first)) return undefined;
  return {
    kind: "read",
    item: itemIndex,
    id,
    tool,
    path: m[1].trim(),
    uri,
    first,
    last,
    chars: (item.content ?? "").length,
  };
}

/** Tool-call ids of superseded reads, with the text that replaces their output. */
export function findSupersededReads(
  history: ChatHistoryItem[],
): Map<string, Stub> {
  // Only what follows the latest summary is sent to the model.
  let from = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].conversationSummary) {
      from = i + 1;
      break;
    }
  }

  const events: (ReadEvent | EditEvent)[] = [];
  history.slice(from).forEach((item, itemIndex) => {
    for (const st of item.toolCallStates ?? []) {
      if (st.status !== "done") continue;
      const name = st.toolCall.function?.name ?? "";
      if (READ_TOOLS.has(name)) {
        const read = asReadEvent(
          itemIndex,
          st.toolCall.id ?? st.toolCallId,
          name,
          st.output ?? [],
        );
        if (read) events.push(read);
        continue;
      }
      const paths = editedPaths(st);
      if (paths.length) events.push({ kind: "edit", item: itemIndex, paths });
    }
  });

  const stubs = new Map<string, Stub>();
  events.forEach((ev, i) => {
    if (ev.kind !== "read") return;
    let why: string | undefined;
    for (const later of events.slice(i + 1)) {
      if (later.kind === "read") {
        if (
          later.uri === ev.uri &&
          later.first <= ev.first &&
          later.last >= ev.last
        ) {
          why = "the same lines were read again later";
          break;
        }
      } else if (
        // an edit in the same step could not have been based on this result yet
        later.item > ev.item &&
        later.paths.some((p) => isSameFile(ev.uri, p))
      ) {
        why = "the file was edited afterwards";
        break;
      }
    }
    if (why) {
      stubs.set(ev.id, {
        text: `[${ev.tool} ${ev.path} (lines ${ev.first}-${ev.last}) omitted: ${why}. Call ${ev.tool} again if you need it.]`,
        chars: ev.chars,
      });
    }
  });
  return stubs;
}

// Stubs already applied, per session. A stub is kept until the history no longer justifies it,
// so a message does not change again from one step to the next.
const applied = new Map<string, Map<string, string>>();
const MAX_SESSIONS = 5;

/**
 * The stubs to use for this request. New stubs are added in one batch, once enough context would
 * be freed to be worth changing the start of the prompt (llama.cpp reprocesses everything after
 * the first changed message). Between batches the result does not change.
 */
export function selectStubbedToolOutputs(
  sessionId: string,
  history: ChatHistoryItem[],
  contextLength: number,
): ReadonlyMap<string, string> {
  const eligible = findSupersededReads(history);
  const previous = applied.get(sessionId);
  const kept = new Map<string, string>();
  let pendingChars = 0;
  for (const [id, stub] of eligible) {
    const text = previous?.get(id);
    if (text !== undefined) kept.set(id, text);
    else pendingChars += stub.chars;
  }

  const threshold = Math.max(BATCH_MIN_TOKENS, contextLength * BATCH_SHARE);
  if (pendingChars / CHARS_PER_TOKEN >= threshold) {
    for (const [id, stub] of eligible) {
      if (!kept.has(id)) kept.set(id, stub.text);
    }
  }

  applied.delete(sessionId); // keep insertion order = recency
  applied.set(sessionId, kept);
  while (applied.size > MAX_SESSIONS) {
    const oldest = applied.keys().next().value;
    if (oldest === undefined) break;
    applied.delete(oldest);
  }
  return kept;
}
