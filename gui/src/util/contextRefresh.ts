import type { ContextItem, IDE, Problem } from "core";
import { affectedNames, symbolDelta, SymbolDelta } from "core/util/symbolDelta";
import type { IIdeMessenger } from "../context/IdeMessenger";
import {
  peekRuntime,
  runtimeFileChangedOutside,
  runtimeFileSeen,
  runtimeMarkStale,
} from "./agentRuntime";
import { fingerprint, resolveFileUri } from "./staleFileGuard";

/**
 * Context refresh after an accepted edit. Everything here is deterministic and local: a symbol
 * outline before/after, the cached import graph, and the IDE's own diagnostics. No model, no
 * build, no test run, no project-wide reindex.
 *
 *   Level 1  the edited file: what changed, earlier reads of it are outdated
 *   Level 2  importers that use a changed name: marked possibly outdated, never read for you
 *   Level 3  imports or top-level symbols changed: said so, the dependency graph is mtime-based
 *            and refreshes itself on the next lookup
 */

const DIAGNOSTICS_WAIT_MS = 1200;
const DIAGNOSTICS_WAIT_QUIET_MS = 400;
const POLL_MS = 250;
const MAX_LIST = 6;

// ---------------------------------------------------------------- diagnostics

/** Baselines captured before an edit is applied, keyed by apply stream id. */
const baselines = new Map<string, Problem[]>();
/** Whether this IDE has ever reported a problem (if never, waiting for diagnostics is mostly idle). */
let ideReportsProblems = false;

async function problemsOf(
  ide: IDE,
  uri: string,
): Promise<Problem[] | undefined> {
  try {
    const list = await ide.getProblems(uri);
    if (list.length > 0) ideReportsProblems = true;
    return list;
  } catch {
    return undefined;
  }
}

/** Call before the edit is applied: what the IDE reports for the file now. */
export async function captureBaseline(
  ide: IDE,
  streamId: string,
  filepath: string | undefined,
) {
  if (!filepath) return;
  const list = await problemsOf(ide, filepath);
  if (!list) return;
  baselines.set(streamId, list);
  while (baselines.size > 40) {
    const first = baselines.keys().next().value;
    if (first === undefined) break;
    baselines.delete(first);
  }
}

function isError(p: Problem): boolean {
  return p.severity === undefined || p.severity === "error";
}

/** Line numbers move with edits, so a problem is identified by its severity and message. */
function bag(list: Problem[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const p of list) {
    const k = `${p.severity ?? "?"}|${p.message}`;
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return m;
}

function newlyIntroduced(before: Problem[], after: Problem[]): Problem[] {
  const had = bag(before);
  const out: Problem[] = [];
  for (const p of after) {
    const k = `${p.severity ?? "?"}|${p.message}`;
    const n = had.get(k) ?? 0;
    if (n > 0) had.set(k, n - 1);
    else out.push(p);
  }
  return out;
}

interface DiagnosticsResult {
  /** Problems that were not there before the edit (errors only when severity is known). */
  fresh: Problem[];
  /** Milliseconds waited for the IDE. */
  waited: number;
  /** False when no baseline existed or the IDE could not be asked. */
  known: boolean;
}

async function diagnosticsDelta(
  ide: IDE,
  streamId: string,
  filepath: string,
): Promise<DiagnosticsResult> {
  const base = baselines.get(streamId);
  baselines.delete(streamId);
  if (!base) return { fresh: [], waited: 0, known: false };

  const start = Date.now();
  const limit = ideReportsProblems
    ? DIAGNOSTICS_WAIT_MS
    : DIAGNOSTICS_WAIT_QUIET_MS;
  const before = bag(base);
  let latest: Problem[] | undefined;
  // Language servers report a moment after the change; stop as soon as the picture differs.
  for (;;) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    latest = (await problemsOf(ide, filepath)) ?? latest;
    if (!latest) return { fresh: [], waited: Date.now() - start, known: false };
    const now = bag(latest);
    const differs =
      now.size !== before.size ||
      [...now].some(([k, n]) => before.get(k) !== n);
    if (differs || Date.now() - start >= limit) break;
  }
  return {
    fresh: newlyIntroduced(base, latest).filter(isError),
    waited: Date.now() - start,
    known: true,
  };
}

// -------------------------------------------------------------------- refresh

export interface FileRefresh {
  path: string;
  delta?: SymbolDelta;
  affected: string[];
  importers: number;
  diagnostics: DiagnosticsResult;
}

/** Per-file results of one multi-file tool call, until its last file is accepted. */
const collected = new Map<string, FileRefresh[]>();

function shortName(path: string): string {
  return path
    .replace(/^file:\/\//, "")
    .split("/")
    .slice(-3)
    .join("/");
}

function list(names: string[]): string {
  const shown = names.slice(0, MAX_LIST).join(", ");
  return names.length > MAX_LIST
    ? `${shown} (+${names.length - MAX_LIST} more)`
    : shown;
}

function describe(r: FileRefresh): string {
  const lines: string[] = [];
  const d = r.delta;
  if (d) {
    const head = d.created
      ? "new file"
      : `+${d.linesAdded} -${d.linesRemoved} lines`;
    const parts: string[] = [];
    if (d.added.length) parts.push(`added ${list(d.added)}`);
    if (d.changed.length) parts.push(`changed ${list(d.changed)}`);
    if (d.removed.length) parts.push(`removed ${list(d.removed)}`);
    if (d.importsChanged && !d.created) parts.push("imports changed");
    lines.push(
      `- ${shortName(r.path)}: ${head}${parts.length ? "; " + parts.join("; ") : ""}`,
    );
  } else {
    lines.push(`- ${shortName(r.path)}: edited`);
  }
  if (r.affected.length > 0) {
    lines.push(
      `  possibly affected (import it and use the changed names): ${list(r.affected.map(shortName))}`,
    );
  } else if (r.delta?.interfaceChanged && r.importers > 0) {
    lines.push(
      `  ${r.importers} file(s) import it; none of the sampled ones use the changed names`,
    );
  }
  const dg = r.diagnostics;
  if (dg.known) {
    if (dg.fresh.length === 0) {
      lines.push(
        `  no new errors reported by the editor (checked ${dg.waited} ms after the edit)`,
      );
    } else {
      lines.push(
        `  NEW errors: ${dg.fresh
          .slice(0, 4)
          .map(
            (p) =>
              `line ${p.range.start.line + 1}: ${p.message.split("\n")[0].slice(0, 140)}`,
          )
          .join(
            " | ",
          )}${dg.fresh.length > 4 ? ` (+${dg.fresh.length - 4} more)` : ""}`,
      );
    }
  }
  return lines.join("\n");
}

/**
 * An edit to one file was accepted. `final` is true for the last file of the tool call. Returns
 * the note for the tool result when final, otherwise undefined (the file's part is kept).
 */
export async function refreshAfterAccept(args: {
  ide: IDE;
  ideMessenger: IIdeMessenger;
  sessionId: string;
  toolCallId: string;
  streamId: string;
  filepath: string;
  before?: string;
  after?: string;
  final: boolean;
}): Promise<ContextItem | undefined> {
  const {
    ide,
    ideMessenger,
    sessionId,
    toolCallId,
    streamId,
    filepath,
    before,
    after,
  } = args;
  let delta: SymbolDelta | undefined;
  try {
    if (
      after !== undefined &&
      before !== undefined &&
      fingerprint(before) !== fingerprint(after)
    ) {
      delta = symbolDelta(before, after, filepath);
    }
  } catch {
    /* the outline is regex based; a failure only costs the symbol detail */
  }

  // Level 1: what the agent read of this file earlier no longer matches
  if (delta) {
    runtimeMarkStale(
      sessionId,
      filepath,
      `edited by you (+${delta.linesAdded} -${delta.linesRemoved}); earlier line numbers moved`,
    );
  }

  // Level 2/3: only when something other files can see changed
  let affected: string[] = [];
  let importers = 0;
  if (delta && (delta.interfaceChanged || delta.importsChanged)) {
    const names = affectedNames(delta);
    if (names.length > 0) {
      try {
        const res = await ideMessenger.request("context/affected", {
          path: filepath.replace(/^file:\/\//, ""),
          symbols: names,
        });
        if (res.status === "success") {
          affected = res.content.affected;
          importers = res.content.importers;
        }
      } catch {
        /* the graph is a convenience */
      }
      for (const a of affected) {
        runtimeMarkStale(
          sessionId,
          a,
          `uses ${list(names.slice(0, 3))} from ${shortName(filepath)}, which changed`,
        );
      }
    }
  }

  const diagnostics = await diagnosticsDelta(ide, streamId, filepath);
  const parts = collected.get(toolCallId) ?? [];
  parts.push({ path: filepath, delta, affected, importers, diagnostics });
  collected.set(toolCallId, parts);
  if (!args.final) return undefined;

  collected.delete(toolCallId);
  const body = parts.map(describe).join("\n");
  return {
    name: "Context update",
    description: "",
    hidden: true,
    content: `Context update (computed from the edit, no model involved). Anything you read of these files before is outdated:\n${body}`,
  };
}

/** Rejected or errored: nothing to refresh, drop what was captured for it. */
export function discardRefresh(toolCallId: string, streamId: string) {
  collected.delete(toolCallId);
  baselines.delete(streamId);
}

// ------------------------------------------------------- changes made outside

const MAX_CHECKED = 10;

/**
 * At the start of a step: did a file the agent read change on disk without the agent writing it
 * (the user typing, a formatter, another tool)? Costs one stat call for at most ten files, and a
 * read only for a file whose modification time moved.
 */
export async function checkOutsideChanges(
  ide: IDE,
  sessionId: string,
): Promise<void> {
  const rt = peekRuntime(sessionId);
  if (!rt?.taskId) return;
  const candidates = rt.files
    .filter(
      (f) =>
        f.read && f.fp !== undefined && f.mtime !== undefined && !f.external,
    )
    .slice(-MAX_CHECKED);
  if (candidates.length === 0) return;
  try {
    const uris = new Map<string, (typeof candidates)[number]>();
    for (const f of candidates) {
      const uri = await resolveFileUri(ide, f.path);
      if (uri) uris.set(uri, f);
    }
    if (uris.size === 0) return;
    const stats = await ide.getFileStats([...uris.keys()]);
    for (const [uri, f] of uris) {
      const mtime = stats[uri]?.lastModified;
      if (mtime === undefined || mtime === f.mtime) continue;
      const fp = fingerprint(await ide.readFile(uri));
      if (fp !== f.fp) runtimeFileChangedOutside(sessionId, f.path, fp);
      else runtimeFileSeen(sessionId, f.path, fp, { mtime }); // touched, same text: stop re-checking
    }
  } catch {
    /* best effort */
  }
}
