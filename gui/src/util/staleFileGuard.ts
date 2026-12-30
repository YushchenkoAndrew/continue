import type { IDE } from "core";
import { findInWorkspace } from "core/util/workspacePath";
import { joinPathsToUri } from "core/util/uri";
import { BuiltInToolNames } from "core/tools/builtIn";
import { perf } from "core/util/perfTrace";
import { formatNumberedLines } from "core/tools/implementations/readBudget";
import { runtimeFileChangedOutside, runtimeFileSeen } from "./agentRuntime";

/**
 * Remembers what the model last read or wrote of each file, so an edit can be
 * refused when the file changed in between (format on save, the user typing).
 * It costs one file read per edit and no model call.
 */

/** Edits that depend on the file still looking the way the model last saw it. */
const GUARDED = new Set<string>([
  BuiltInToolNames.EditExistingFile,
  BuiltInToolNames.SingleFindAndReplace,
  BuiltInToolNames.MultiEdit,
  BuiltInToolNames.ReplaceLines,
  BuiltInToolNames.InsertLines,
]);

/** Tools after which the model knows the file's content. */
const READS = new Set<string>([
  BuiltInToolNames.ReadFile,
  BuiltInToolNames.ReadFileRange,
]);

const MAX_ENTRIES = 300;
/** Inline the fresh content in the refusal only up to this size. */
const INLINE_MAX_LINES = 400;
const INLINE_MAX_CHARS = 24000;

const seen = new Map<string, string>();

/** Same text regardless of line endings or trailing blank space at the end. */
export function fingerprint(text: string): string {
  const t = text.replace(/\r\n/g, "\n").replace(/\s+$/, "");
  let h = 0x811c9dc5;
  for (let i = 0; i < t.length; i++) {
    h ^= t.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${t.length}:${h.toString(16)}`;
}

function remember(key: string, fp: string) {
  seen.delete(key); // keep insertion order = recency
  seen.set(key, fp);
  while (seen.size > MAX_ENTRIES) {
    const oldest = seen.keys().next().value;
    if (oldest === undefined) break;
    seen.delete(oldest);
  }
}

/**
 * Workspace folders, asked once for all callers that ask at the same time (the tools of one step
 * are checked in parallel). Nothing is kept after the answer arrived, so it can never be stale.
 */
const dirsInFlight = new WeakMap<IDE, Promise<string[]>>();
function workspaceDirs(ide: IDE): Promise<string[]> {
  let p = dirsInFlight.get(ide);
  if (!p) {
    p = Promise.resolve()
      .then(() => ide.getWorkspaceDirs())
      .finally(() => dirsInFlight.delete(ide));
    dirsInFlight.set(ide, p);
  }
  return p;
}

async function resolve(
  ide: IDE,
  filepath: unknown,
): Promise<string | undefined> {
  if (typeof filepath !== "string" || !filepath.trim()) return undefined;
  try {
    // the same file the edit resolves to, also for an absolute path
    return (await findInWorkspace(filepath, ide, await workspaceDirs(ide))).uri;
  } catch {
    return undefined; // missing file etc.: nothing to guard
  }
}

/**
 * The file a guarded edit was checked against, kept until the same tool call is recorded after it
 * ran, so the path is not resolved twice (two IPC calls). Per tool call, dropped when used.
 */
const resolvedForCall = new Map<string, string>();
const MAX_RESOLVED = 50;
function rememberResolved(toolCallId: string | undefined, uri: string) {
  if (!toolCallId) return;
  resolvedForCall.set(toolCallId, uri);
  while (resolvedForCall.size > MAX_RESOLVED) {
    const oldest = resolvedForCall.keys().next().value;
    if (oldest === undefined) break;
    resolvedForCall.delete(oldest);
  }
}

/** The file URI for a path or URI the model or the IDE gave, or undefined when it does not exist. */
export function resolveFileUri(
  ide: IDE,
  filepath: unknown,
): Promise<string | undefined> {
  return resolve(ide, filepath);
}

/** Fingerprint of a file's current content, or undefined when it cannot be read. */
export async function fileFingerprint(
  ide: IDE,
  filepath: unknown,
): Promise<string | undefined> {
  try {
    const uri = await resolve(ide, filepath);
    return uri ? fingerprint(await ide.readFile(uri)) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Call after a tool finished successfully. Records what the model now knows:
 * for a new file the exact text it wrote (so a later format-on-save counts as a
 * change); otherwise the file's content at this moment.
 */
export async function recordFileKnowledge(
  ide: IDE,
  sessionId: string,
  toolName: string,
  args: Record<string, unknown> | undefined,
  toolCallId?: string,
): Promise<void> {
  try {
    const isCreate = toolName === BuiltInToolNames.CreateNewFile;
    const known = toolCallId ? resolvedForCall.get(toolCallId) : undefined;
    if (toolCallId) resolvedForCall.delete(toolCallId);
    if (!isCreate && !GUARDED.has(toolName) && !READS.has(toolName)) return;
    const needsRead = !(isCreate && typeof args?.contents === "string");
    // The content and the modification time are independent of each other and of the check that
    // the file exists: with one workspace folder they are asked together with it (the file was
    // just read or written, so it almost always exists), instead of one round trip after the other.
    const readAndStat = (u: string) =>
      Promise.all([
        needsRead ? ide.readFile(u) : Promise.resolve(args?.contents as string),
        Promise.resolve()
          .then(() => ide.getFileStats([u]))
          .then((stats) => stats[u]?.lastModified)
          // the outside-change check just has nothing to compare
          .catch(() => undefined as number | undefined),
      ]);
    let uri = known;
    let pair: Awaited<ReturnType<typeof readAndStat>> | undefined;
    if (!uri) {
      const filepath = args?.filepath;
      if (typeof filepath !== "string" || !filepath.trim()) return;
      const dirs = await workspaceDirs(ide);
      // written plainly, its place is known without asking for it first
      if (
        dirs.length === 1 &&
        /^[\w-][^\\"'`]*$/.test(filepath) &&
        !/(^|\/)\.\.?\/|^\w:/.test(filepath)
      ) {
        const candidate = joinPathsToUri(dirs[0], filepath);
        const [exists, got] = await Promise.all([
          ide.fileExists(candidate),
          // a read that fails (the file is gone) is the same as "does not exist" here
          readAndStat(candidate).catch(() => undefined),
        ]);
        if (!exists || !got) return;
        uri = candidate;
        pair = got;
      } else {
        uri = await resolve(ide, filepath);
      }
    }
    if (!uri) return;
    if (needsRead) perf.fileRead(sessionId, uri);
    const [text, mtime] = pair ?? (await readAndStat(uri));
    const fp = fingerprint(text);
    remember(`${sessionId}|${uri}`, fp);
    runtimeFileSeen(sessionId, String(args?.filepath), fp, {
      read: READS.has(toolName),
      modified: isCreate || GUARDED.has(toolName),
      mtime,
    });
  } catch {
    // best effort: never break a tool call over bookkeeping
  }
}

/**
 * An edit that waited for an earlier edit to the same file is about to run against the file as it
 * is now. That is the file the earlier edit left, so it is what the model can be taken to know.
 */
export async function adoptCurrentFile(
  ide: IDE,
  sessionId: string,
  args: Record<string, unknown> | undefined,
): Promise<void> {
  try {
    const uri = await resolve(ide, args?.filepath);
    if (!uri) return;
    perf.fileRead(sessionId, uri);
    remember(`${sessionId}|${uri}`, fingerprint(await ide.readFile(uri)));
  } catch {
    /* the guard simply stays as it was */
  }
}

/**
 * Before a guarded edit: if the file differs from what the model last saw,
 * return a message to hand back instead of editing. Small files come with their
 * current content so the model can retry in the next step.
 */
export async function staleFileRefusal(
  ide: IDE,
  sessionId: string,
  toolName: string,
  args: Record<string, unknown> | undefined,
  toolCallId?: string,
): Promise<string | undefined> {
  if (!GUARDED.has(toolName)) return undefined;
  try {
    const uri = await resolve(ide, args?.filepath);
    if (!uri) return undefined;
    rememberResolved(toolCallId, uri);
    const key = `${sessionId}|${uri}`;
    const known = seen.get(key);
    if (known === undefined) return undefined; // never saw it here: nothing to compare

    perf.fileRead(sessionId, uri);
    const current = await ide.readFile(uri);
    const currentFp = fingerprint(current);
    if (currentFp === known) return undefined;

    const name = String(args?.filepath);
    runtimeFileChangedOutside(sessionId, name, currentFp);
    const head =
      `${name} changed since you last read or wrote it (it was probably formatted on save or edited by the user), ` +
      `so this edit was NOT applied, to avoid editing the wrong place.`;
    const lines = current.split("\n");
    if (
      lines.length <= INLINE_MAX_LINES &&
      current.length <= INLINE_MAX_CHARS
    ) {
      remember(key, currentFp); // the model sees it now
      runtimeFileSeen(sessionId, name, currentFp, { read: true });
      return (
        `${head} Its current content is below, with line numbers. Redo the edit against this text.\n\n` +
        formatNumberedLines(lines, 1)
      );
    }
    return (
      `${head} Read the part you need first (read_file_range, read_symbol or file_outline), ` +
      `then redo the edit with the current text and line numbers.`
    );
  } catch {
    return undefined;
  }
}

/** For tests and new sessions. */
export function resetFileKnowledge() {
  seen.clear();
  resolvedForCall.clear();
}
