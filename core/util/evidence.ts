import { ContextItem } from "..";
import { BuiltInToolNames as T } from "../tools/builtIn";
import { searchTerms } from "./loopControl";

/**
 * What the read-only tools already returned in a session, and whether it still holds.
 *
 * Pure data, no Node or IDE imports: the caller supplies the version of what a call depends on
 * (see VersionScope) and the registry only compares. A result is reused when the same question is
 * asked of the same version; anything else runs. Contents are kept in memory for the session and
 * are never persisted (the task ledger keeps one-line summaries instead).
 */

export type VersionScope =
  /** the content of one file */
  | "file"
  /** the files of the workspace on disk */
  | "workspace"
  /** the commit that is checked out */
  | "git-head"
  /** commits and refs */
  | "git-history"
  /** one commit, named by its hash: that never changes */
  | "git-object"
  /** commits, refs, index and working tree */
  | "git-tree";

export interface RepoVersion {
  root: string;
  /** HEAD */
  commit: string;
  /** HEAD and all refs */
  head: string;
  index: string;
}

/** The current versions, as the core reports them (see workspaceVersion.ts). */
export interface EvidenceVersion {
  workspace: number;
  gitHead: string;
  gitIndex: string;
  /** The same per repository, so that a commit in one does not touch results of another. */
  repos?: RepoVersion[];
  /** Changes made outside the editor are noticed too; otherwise results only count for a while. */
  watched: boolean;
  /** What changed since the state that was asked about; missing when that is not known. */
  changed?: { files: string[]; structure: boolean };
}

const FILE_TOOLS = new Set<string>([
  T.ReadFile,
  T.ReadFileRange,
  T.ReadSymbol,
  T.FileOutline,
]);
const LINE_READS = new Set<string>([T.ReadFile, T.ReadFileRange]);
const WORKSPACE_TOOLS = new Set<string>([
  T.GrepSearch,
  T.FileGlobSearch,
  T.CodebaseTool,
  T.LSTool,
  T.FindDefinition,
  T.FindReferences,
  T.GetTypeDefinition,
  T.GetImplementations,
  T.GetHoverInfo,
  T.GetCallHierarchy,
  T.ProjectMap,
  T.DependencyGraph,
  T.FindTests,
  T.RunReadScript,
  T.ProjectInspect,
  T.ApiInspect,
]);
const GIT_HISTORY = new Set<string>([
  T.GitLog,
  T.GitShow,
  T.GitBranches,
  T.GitFileHistory,
  T.GitSearchCommits,
]);
const COMMIT_LISTS = new Set<string>([
  T.GitLog,
  T.GitFileHistory,
  T.GitSearchCommits,
]);
const HASH = /^[0-9a-f]{7,64}$/i;
/** `HEAD`, `HEAD~2`, or not said, which means HEAD. */
const ofHead = (rev: unknown) =>
  !rev || /^(HEAD|@)([~^]\d*)*$/.test(String(rev));
const GIT_TREE = new Set<string>([T.GitStatus, T.ViewDiff]);

/**
 * Of these tools results may be on the disk with the task (see evidenceStore.ts): no text of files,
 * nothing that a command, a tool of the user, an MCP server or the web returned.
 */
export const KEPT_ON_DISK = new Set<string>([
  T.GrepSearch,
  T.FileGlobSearch,
  T.LSTool,
  T.CodebaseTool,
  T.FileOutline,
  T.FindDefinition,
  T.FindReferences,
  T.GetTypeDefinition,
  T.GetImplementations,
  T.GetCallHierarchy,
  T.ProjectMap,
  T.DependencyGraph,
  T.FindTests,
  T.GitLog,
  T.GitShow,
  T.GitDiff,
  T.GitChangedFiles,
  T.GitBranches,
  T.GitFileHistory,
  T.GitSearchCommits,
  T.GitBlame,
  T.GitStatus,
  T.RunTests,
]);

/** What a call's result depends on, or undefined when results must never be reused. */
export function scopeOf(tool: string, args: any): VersionScope | undefined {
  if (FILE_TOOLS.has(tool)) return "file";
  // it also says what stands in files that are not watched
  if (tool === T.ProjectInspect && args?.what === "environment")
    return undefined;
  if (WORKSPACE_TOOLS.has(tool)) return "workspace";
  if (tool === T.GitShow && HASH.test(String(args?.rev ?? "")))
    return "git-object";
  if (GIT_HISTORY.has(tool))
    return tool !== T.GitBranches &&
      args?.all_branches !== true &&
      args?.all_branches !== "true" &&
      ofHead(args?.rev) &&
      ofHead(args?.ref)
      ? "git-head"
      : "git-history";
  if (GIT_TREE.has(tool)) return "git-tree";
  if (tool === T.GitDiff || tool === T.GitChangedFiles)
    return args?.from && args?.to ? "git-history" : "git-tree";
  if (tool === T.GitBlame)
    return !args?.rev
      ? "git-tree"
      : ofHead(args.rev)
        ? "git-head"
        : "git-history";
  return undefined;
}

/** Results without a watcher are only trusted this long. */
const UNWATCHED_TTL_MS = 60_000;

export function versionKey(
  scope: VersionScope,
  v: EvidenceVersion,
  fileFp?: string,
  /** Root of the repository the result is from, once that is known. */
  repo?: string,
): string {
  const one = v.repos?.find((r) => r.root === repo);
  if (one)
    v = {
      ...v,
      gitHead: `${one.root}@${one.head}`,
      gitIndex: one.index,
      repos: [one],
    };
  switch (scope) {
    case "file":
      return `f:${fileFp ?? "?"}`;
    case "workspace":
      // a branch that is checked out changes files, which is noticed as such
      return `w:${v.workspace}${v.watched ? "" : `|${v.gitHead}`}`;
    case "git-object":
      return "o";
    case "git-head":
      return `c:${v.repos?.map((r) => `${r.root}@${r.commit}`).join(";") ?? v.gitHead}`;
    case "git-history":
      return `h:${v.gitHead}`;
    case "git-tree":
      return `t:${v.workspace}|${v.gitHead}|${v.gitIndex}`;
  }
}

/** The state of the workspace a version stands for, if it stands for one. */
export function workspaceCounter(version: string): number | undefined {
  const n = /^w:(\d+)$/.exec(version)?.[1];
  return n ? Number(n) : undefined;
}

export interface ChangedFile {
  path: string;
  /** What it contains now; missing when it is gone or cannot be read. */
  text?: string;
}

/**
 * Whether a search or a listing still holds although files changed: a search does unless one of
 * them was among its results or has a match now, a listing does while no file came or went. What
 * goes by meaning (references, the project map, …) is not guessed at.
 */
export function stillHolds(
  entry: Pick<EvidenceEntry, "tool" | "args" | "items">,
  changed: { files: ChangedFile[]; structure: boolean },
): boolean {
  if (entry.tool === T.LSTool || entry.tool === T.FileGlobSearch)
    return !changed.structure;
  if (entry.tool !== T.GrepSearch) return false;
  let pattern: RegExp;
  try {
    pattern = new RegExp(String(entry.args.query ?? ""), "im");
  } catch {
    return false;
  }
  const found = [...searchedFiles(text(entry.items)).keys()];
  return changed.files.every(
    (f) =>
      !found.some((p) => f.path.endsWith(`/${p}`)) &&
      (f.text === undefined || !pattern.test(f.text)),
  );
}

// --------------------------------------------------------------- fingerprints

const DEFAULTS: Record<string, Record<string, unknown>> = {
  [T.GitLog]: { limit: 20, skip: 0, ref: "HEAD", all_branches: false },
  [T.GitShow]: { rev: "HEAD" },
  [T.GitDiff]: {
    staged: false,
    unstaged: false,
    merge_base: false,
    patch: true,
  },
  [T.GitChangedFiles]: { merge_base: false },
  [T.GitFileHistory]: { limit: 20, skip: 0 },
  [T.GitSearchCommits]: {
    limit: 20,
    skip: 0,
    mode: "message",
    all_branches: false,
  },
  [T.ReadFile]: { startLine: 1 },
  [T.LSTool]: { recursive: false },
  [T.FileOutline]: { offset: 0 },
};
const PATH_ARGS = new Set(["filepath", "path", "dirPath", "file"]);

export function normalizePathArg(p: string): string {
  const s = p
    .trim()
    .replace(/^file:\/\//, "")
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/\/$/, "");
  return s === "" ? "." : s;
}

/**
 * The same question written differently has the same fingerprint: argument order, defaults spelled
 * out, `./` in paths, spaces around a query, a lone alternative or needless escapes in a pattern.
 */
export function normalizeArgs(
  tool: string,
  args: any,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const defaults = DEFAULTS[tool] ?? {};
  for (const key of Object.keys(args ?? {}).sort()) {
    let v = args[key];
    if (v === undefined || v === null || v === "") continue;
    if (typeof v === "string") {
      if (/^\d+$/.test(v) && typeof defaults[key] === "number") v = Number(v);
      else if (v === "true" || v === "false") v = v === "true";
      else if (PATH_ARGS.has(key)) v = normalizePathArg(v);
      else v = v.replace(/\s+/g, " ").trim();
    }
    if (tool === T.GrepSearch && key === "query" && typeof v === "string")
      v = normalizePattern(v);
    if (defaults[key] === v) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    out[key] = v;
  }
  return out;
}

/** `(output)`, `.*output.*`, `Output` and `output|output` find what `output` finds. */
function normalizePattern(pattern: string): string {
  let p = pattern.replace(/\\([-_/"'`:;,@#%&=<>~!])/g, "$1");
  if (!p.includes("\\")) p = p.toLowerCase(); // the search ignores case
  const alternatives = [...new Set(p.split("|").map((a) => a.trim()))].sort();
  if (!/[()[\]]/.test(p)) p = alternatives.join("|");
  const single = /^\(?(?:\.\*)?([\w-]+)(?:\.\*)?\)?$/.exec(p);
  return single ? single[1] : p;
}

export function operationKey(tool: string, args: any): string {
  const name = tool === T.ReadFileRange ? T.ReadFile : tool;
  return `${name}:${JSON.stringify(normalizeArgs(name, args))}`;
}

function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

// ------------------------------------------------------------------- summaries

const clip = (s: string, max: number) =>
  s.length > max ? `${s.slice(0, max - 1)}…` : s;
const text = (items: ContextItem[]) => items.map((i) => i.content).join("\n");

/** `path (lines a-b)` from a read result's description. */
export function readRange(
  items: ContextItem[],
): { path: string; first: number; last: number; total?: number } | undefined {
  const m = /^(.*?)\s*\(lines (\d+)-(\d+)\)\s*$/.exec(
    items[0]?.description ?? "",
  );
  if (!m) return undefined;
  const total = /\[lines \d+-\d+ of (\d+)/.exec(items[0].content)?.[1];
  return {
    path: m[1],
    first: Number(m[2]),
    last: Number(m[3]),
    total: total ? Number(total) : undefined,
  };
}

function searchedFiles(content: string): Map<string, number> {
  const files = new Map<string, number>();
  let current: string | undefined;
  for (const line of content.split("\n")) {
    const file = /^\.\/(\S.*)$/.exec(line);
    if (file) {
      current = file[1];
      files.set(current, files.get(current) ?? 0);
    } else if (current && line.trim() && line !== "--") {
      files.set(current, files.get(current)! + 1);
    }
  }
  return files;
}

/** Less than this is not worth a reference. */
const MIN_SAVED = 1200;
/**
 * The same search again after files changed: what is different from the earlier result, by file, when
 * most of it is as it was. The new result stays complete in the registry.
 */
export function comparedWith(
  before: string,
  after: string,
  ref: string,
): string | undefined {
  const blocks = (s: string) => {
    const [head, ...rest] = s.split(/^(?=\.\/\S)/m);
    return {
      head,
      files: new Map(
        rest.map((b) => {
          const end = b.indexOf("\n");
          return [b.slice(2, end < 0 ? undefined : end), b.trimEnd()] as const;
        }),
      ),
    };
  };
  const old = blocks(before);
  const now = blocks(after);
  const same = [...now.files].filter(([f, b]) => old.files.get(f) === b);
  const saved = same.reduce((n, [f, b]) => n + b.length - f.length, 0);
  if (saved < MIN_SAVED || saved < after.length / 2) return undefined;
  const gone = [...old.files.keys()].filter((f) => !now.files.has(f));
  const other = [...now.files].filter(([f, b]) => old.files.get(f) !== b);
  return [
    now.head.trimEnd(),
    `Compared with ${ref}, the same search before files changed:`,
    `as in ${ref}: ${same
      .slice(0, 12)
      .map(([f]) => f)
      .join(", ")}${same.length > 12 ? `, and ${same.length - 12} more` : ""}`,
    ...(gone.length > 0 ? [`no longer in it: ${gone.join(", ")}`] : []),
    ...(other.length > 0
      ? ["different or new:", ...other.map(([, b]) => b)]
      : ["nothing is different"]),
  ]
    .filter(Boolean)
    .join("\n");
}

/** One line on what a call established. Paths, counts and Git subjects; never source text. */
export function summarizeResult(
  tool: string,
  args: any,
  items: ContextItem[],
): string {
  const content = text(items);
  const range = readRange(items);
  if (FILE_TOOLS.has(tool) && range) {
    const symbol =
      tool === T.ReadSymbol && args?.symbol
        ? `${clip(String(args.symbol), 60)} in `
        : "";
    return `${symbol}${range.path} lines ${range.first}-${range.last}${range.total ? ` of ${range.total}` : ""}`;
  }
  const long = /^(\S.*): (\d+) lines, about \d+ tokens .*Too long/.exec(
    content,
  );
  if (LINE_READS.has(tool) && long)
    return `outline of ${long[1]} (${long[2]} lines, too long to return as a whole)`;
  const status = /^Status: (.+)$/m.exec(content)?.[1];
  if (tool === T.ReadSymbol && status)
    return `${clip(String(args?.symbol), 60)} in ${args?.filepath}: ${clip(status, 110)}`;
  if (tool === T.FileOutline)
    return `outline of ${args?.filepath}${args?.query ? ` for "${clip(String(args.query), 40)}"` : ""}`;
  if (tool === T.GrepSearch || tool === T.FileGlobSearch) {
    const q = clip(String(args?.query ?? args?.pattern ?? ""), 60);
    const files = [...searchedFiles(content).keys()];
    const matches = /: (?:more than )?\d+ match/.exec(content.split("\n")[0]);
    if (tool === T.GrepSearch && files.length > 0)
      return `"${q}":${matches ? `${matches[0].slice(1).replace(/ match$/, "")} ${/ 1 match$/.test(matches[0]) ? "match" : "matches"}` : ""} in ${files.length} file${files.length > 1 ? "s" : ""}: ${files.slice(0, 4).join(", ")}${files.length > 4 ? ", …" : ""}`;
    if (/no (results|files|matches)/i.test(content))
      return `"${q}": no matches`;
    return `"${q}": ${content.split("\n").filter(Boolean).length} result lines`;
  }
  if (/^git_/.test(tool)) {
    const lines = content.split("\n");
    const branch = lines.find((l) => /^current branch:/.test(l));
    const commits = lines.filter((l) => /^[0-9a-f]{10} \S+ /.test(l));
    const changes = lines.find((l) => /^summary:|file\(s\) changed/.test(l));
    const first = commits[0]
      ? `${commits.length} commits, newest ${clip(commits[0].replace(/ \S+ [^|]*\| /, " "), 80)}`
      : undefined;
    const got = [
      branch && clip(branch, 60),
      changes && clip(changes, 80),
      first,
    ]
      .filter(Boolean)
      .join("; ");
    return (
      got || clip(lines.find((l) => l && !/^(repo:|\()/.test(l)) ?? "done", 100)
    );
  }
  const head = content.split("\n").find((l) => l.trim()) ?? "no output";
  return clip(head.trim(), 120);
}

/**
 * Hashes of the separate facts a result carries, to tell a search that found something from one
 * that returned what was already known in other words.
 */
export function factsOf(tool: string, items: ContextItem[], version: string) {
  const facts = new Set<number>();
  const content = text(items);
  if (FILE_TOOLS.has(tool)) {
    const path = readRange(items)?.path ?? items[0]?.name ?? "";
    let numbered = false;
    for (const l of content.split("\n")) {
      const m = /^\s*(\d+)\| /.exec(l);
      if (!m) continue;
      numbered = true;
      facts.add(hash(`${path}#${m[1]}#${version}`));
    }
    if (numbered) return facts;
  }
  let file = "";
  for (const raw of content.split("\n")) {
    // with or without its number, a line that was found is the same line
    const l = file ? raw.replace(/^\d+[:-]/, "").trim() : raw.trim();
    if (/^\.\/\S/.test(l)) file = l;
    if (/^"(.*)" in the workspace \(case ignored/.test(l)) continue;
    if (l.length < 3 || /^\[|^\(.*\)$|^showing \d|^repo:/.test(l)) continue;
    facts.add(hash(`${file}#${l}`));
  }
  return facts;
}

// -------------------------------------------------------------------- registry

export interface EvidenceEntry {
  key: string;
  tool: string;
  version: string;
  items: ContextItem[];
  summary: string;
  at: number;
  /** `E7`: how the model and the ledger refer to it. */
  ref: string;
  args: Record<string, unknown>;
  /** Repository the result says it is from. */
  repo?: string;
  /** For `git_show`: the commit that was shown. */
  commit?: string;
  /** Files that changed since without touching it. */
  survived?: string[];
  /** Tool call whose result holds it in the conversation, latest last. */
  callId?: string;
  /** Request (user message) it was last asked for again in, and how often. */
  epoch: string;
  repeats: number;
}

interface FileLines {
  version: string;
  path: string;
  uri?: ContextItem["uri"];
  name: string;
  total?: number;
  lines: Map<number, string>;
  epoch: string;
  ref: string;
  /** When its lines were last read from the file. */
  at: number;
  /** Tool call whose result holds the line in the conversation. */
  shown: Map<number, string>;
  repeats: number;
}

export type EvidenceDecision =
  /** Nothing known answers this: run it. `was` is what is known but does not hold any more. */
  | {
      action: "run";
      was?: { ref: string; summary: string; because: "changed" | "asked" };
    }
  /** Known, unchanged, but no longer in front of the model: hand the kept result back. */
  | {
      action: "reuse";
      items: ContextItem[];
      summary: string;
      ref: string;
      survived?: string[];
      /** Only the part of it that was asked for. */
      partOf?: boolean;
    }
  /** Known, unchanged and still in the conversation: point at it. */
  | {
      action: "visible";
      items: ContextItem[];
      summary: string;
      ref: string;
      times: number;
      survived?: string[];
    }
  /** Part of the range is known: only read the rest. */
  | {
      action: "narrow";
      startLine: number;
      endLine: number;
      known: [number, number];
      ref: string;
    };

export interface CallContext {
  /** The user message being worked on: repeats are counted per message. */
  epoch: string;
  /** The call the answer is for; its result will hold what is handed back. */
  callId?: string;
  /** Whether the result of a call is part of what the model gets to see. */
  visible?: (callId: string) => boolean;
  /** How many of these numbered lines may be handed out at once; all if not said. */
  fit?: (lines: string[]) => number;
  /** The user asked to look again: results from before this moment do not count. */
  freshSince?: number;
  watched: boolean;
  now: number;
}

const MAX_ENTRIES = 80;
const MAX_CHARS = 1_500_000;
const MAX_FILES = 40;
const MAX_FACTS = 40_000;
const MIN_POINTER_LINES = 40;
/** A search for words, not a pattern. */
const PLAIN = /^[\w ./:-]{3,}$/;

/** It is about the present state and not older than what the user wants. */
const holds = (e: EvidenceEntry, version: string, ctx: CallContext): boolean =>
  e.version === version &&
  e.at >= (ctx.freshSince ?? 0) &&
  (ctx.watched ||
    version.startsWith("f:") ||
    version === "o" ||
    ctx.now - e.at < UNWATCHED_TTL_MS);

const seen = (
  callId: string | undefined,
  ctx: Pick<CallContext, "visible">,
): boolean =>
  callId !== undefined && (ctx.visible ? ctx.visible(callId) : true);

export class EvidenceRegistry {
  private entries = new Map<string, EvidenceEntry>();
  private files = new Map<string, FileLines>();
  private facts = new Set<number>();
  private chars = 0;

  /** A successful result for this question exists, whatever its version. */
  list(): EvidenceEntry[] {
    return [...this.entries.values()];
  }

  byRef(ref: string): EvidenceEntry | undefined {
    const want = ref.trim().toUpperCase();
    for (const e of this.entries.values()) if (e.ref === want) return e;
    return undefined;
  }

  get(tool: string, args: any): EvidenceEntry | undefined {
    return this.entries.get(operationKey(tool, args));
  }

  /** The files a result does not depend on changed: it holds for the new version, too. */
  rebase(entry: EvidenceEntry, version: string, changed: string[]) {
    entry.version = version;
    entry.survived = [
      ...new Set([...(entry.survived ?? []), ...changed]),
    ].slice(-4);
  }

  decide(
    tool: string,
    args: any,
    version: string,
    ctx: CallContext,
  ): EvidenceDecision {
    let entry = this.entries.get(operationKey(tool, args));
    if (!entry && tool === T.GitShow && !ctx.freshSince) {
      const same = this.sameCommit(args);
      if (same) return this.handOut(same, ctx);
    }
    let was: Extract<EvidenceDecision, { action: "run" }>["was"];
    if (entry && entry.at < (ctx.freshSince ?? 0)) {
      was = { ref: entry.ref, summary: entry.summary, because: "asked" };
      this.drop(entry.key);
      entry = undefined;
    }
    if (entry && holds(entry, version, ctx)) return this.handOut(entry, ctx);
    if (entry && entry.version !== version) {
      was = { ref: entry.ref, summary: entry.summary, because: "changed" };
      this.drop(entry.key);
    }
    if (LINE_READS.has(tool)) {
      const d = this.decideRange(args, version, ctx);
      return d.action === "run" ? { ...d, was: d.was ?? was } : d;
    }
    if (tool === T.GrepSearch && !was) {
      const derived = this.fromWiderSearch(args, version, ctx);
      if (derived) return derived;
    }
    const list = !was && this.wholeList(tool, args, version, ctx);
    if (list) return this.handOut(list, ctx);
    return { action: "run", was };
  }

  private handOut(
    entry: EvidenceEntry,
    ctx: Pick<CallContext, "epoch" | "callId" | "visible">,
  ): EvidenceDecision {
    if (entry.epoch !== ctx.epoch) {
      entry.epoch = ctx.epoch;
      entry.repeats = 0;
    }
    entry.repeats++;
    const { items, summary, ref, survived } = entry;
    if (seen(entry.callId, ctx))
      return {
        action: "visible",
        items,
        summary,
        ref,
        survived,
        times: entry.repeats,
      };
    entry.callId = ctx.callId;
    const range = LINE_READS.has(entry.tool) && readRange(items);
    const file =
      range &&
      this.files.get(normalizePathArg(String(entry.args.filepath ?? "")));
    if (range && file && ctx.callId)
      for (let l = range.first; l <= range.last; l++)
        file.shown.set(l, ctx.callId);
    return { action: "reuse", items, summary, ref, survived };
  }

  /** Hands a kept result out by its id. */
  give(
    entry: EvidenceEntry,
    ctx: Pick<CallContext, "epoch" | "callId" | "visible">,
  ): EvidenceDecision {
    return this.handOut(entry, ctx);
  }

  /** `git_show HEAD` and `git_show <the hash of HEAD>` show the same commit. */
  private sameCommit(args: any): EvidenceEntry | undefined {
    const rev = String(args?.rev ?? "").toLowerCase();
    if (!HASH.test(rev)) return undefined;
    const rest = (a: any) =>
      JSON.stringify({ ...normalizeArgs(T.GitShow, a), rev: undefined });
    return this.list().find(
      (e) => e.commit?.startsWith(rev) && rest(e.args) === rest(args),
    );
  }

  /** A list of commits that was complete is the answer whatever number of them is asked for. */
  private wholeList(
    tool: string,
    args: any,
    version: string,
    ctx: CallContext,
  ): EvidenceEntry | undefined {
    if (!COMMIT_LISTS.has(tool)) return undefined;
    const rest = (a: any) =>
      JSON.stringify({ ...normalizeArgs(tool, a), limit: undefined });
    return this.list().find(
      (e) =>
        e.tool === tool &&
        holds(e, version, ctx) &&
        rest(e.args) === rest(args) &&
        /; end of results$/m.test(text(e.items)),
    );
  }

  /** Earlier searches that can answer this one or are about the same words. */
  related(tool: string, args: any): EvidenceEntry[] {
    const exact = this.entries.get(operationKey(tool, args));
    if (tool !== T.GrepSearch) return exact ? [exact] : [];
    const query = String(normalizeArgs(tool, args).query ?? "");
    const terms = searchTerms(query);
    return this.list().filter((e) => {
      if (e.tool !== tool) return false;
      const other = String(normalizeArgs(tool, e.args).query ?? "");
      return (
        e === exact || query.includes(other) || searchTerms(other) === terms
      );
    });
  }

  /** Searches for the same words in another order or form that were made and still hold. */
  sameTerms(args: any, version: string): EvidenceEntry[] {
    const terms = (a: any) =>
      searchTerms(String(normalizeArgs(T.GrepSearch, a).query ?? ""));
    const want = terms(args);
    return this.list().filter(
      (e) =>
        e.tool === T.GrepSearch &&
        e.version === version &&
        !!want &&
        terms(e.args) === want,
    );
  }

  /**
   * What `output answer` finds is among what `output` found: the lines are picked out of that
   * result. Only for plain words, and only if the earlier result was complete.
   */
  private fromWiderSearch(
    args: any,
    version: string,
    ctx: CallContext,
  ): EvidenceDecision | undefined {
    const query = String(normalizeArgs(T.GrepSearch, args).query ?? "");
    if (!PLAIN.test(query)) return undefined;
    const rest = (a: any) => {
      const { query: _, ...others } = normalizeArgs(T.GrepSearch, a);
      return JSON.stringify(others);
    };
    for (const e of this.entries.values()) {
      if (e.tool !== T.GrepSearch || !holds(e, version, ctx)) continue;
      const wider = String(normalizeArgs(T.GrepSearch, e.args).query ?? "");
      if (
        !PLAIN.test(wider) ||
        !query.includes(wider) ||
        rest(e.args) !== rest(args) ||
        e.items.length !== 1 // a second item says that it was cut
      )
        continue;
      const out: string[] = [];
      let file = "";
      let files = 0;
      let matches = 0;
      let block: string[] = [];
      const found = (l: string) =>
        !/^\d+-/.test(l) && l.toLowerCase().includes(query);
      const flush = () => {
        if (file !== "" || files > 0)
          if (block.some(found)) {
            if (file) {
              out.push(file);
              files++;
              file = "";
            } else out.push("--");
            matches += block.filter(found).length;
            // what matched the wider search only is around it now
            out.push(
              ...block.map((l) => (found(l) ? l : l.replace(/^(\d+):/, "$1-"))),
            );
          }
        block = [];
      };
      for (const l of e.items[0].content.split("\n")) {
        if (/^\.\/\S/.test(l)) {
          flush();
          file = l;
        } else if (l === "--") flush();
        else block.push(l);
      }
      flush();
      if (files > 0)
        out.unshift(
          `"${String(args?.query ?? query)}", picked out of the complete result for "${wider}": ${matches} match${matches === 1 ? "" : "es"} in ${files} file${files === 1 ? "" : "s"}.`,
        );
      return {
        action: "reuse",
        partOf: true,
        ref: e.ref,
        summary:
          files > 0
            ? `"${query}": in ${files} of the files that "${wider}" was found in`
            : `"${query}": no matches, seen from the complete result for "${wider}"`,
        items: [
          {
            ...e.items[0],
            content: out.join("\n") || "The search returned no results.",
          },
        ],
      };
    }
    return undefined;
  }

  private decideRange(
    args: any,
    version: string,
    ctx: CallContext,
  ): EvidenceDecision {
    const file = this.files.get(normalizePathArg(String(args?.filepath ?? "")));
    if (!file) return { action: "run" };
    if (file.version !== version || file.at < (ctx.freshSince ?? 0)) {
      this.files.delete(normalizePathArg(String(args.filepath)));
      return {
        action: "run",
        was: {
          ref: file.ref,
          summary: file.path,
          because: file.version !== version ? "changed" : "asked",
        },
      };
    }
    const from = Math.max(1, Number(args?.startLine) || 1);
    const askedEnd = Number(args?.endLine) || undefined;
    const end = Math.min(askedEnd ?? Infinity, file.total ?? Infinity);
    if (!Number.isFinite(end) || end < from) return { action: "run" };

    if (file.epoch !== ctx.epoch) {
      file.epoch = ctx.epoch;
      file.repeats = 0;
    }
    const visible = (l: number) => seen(file.shown.get(l), ctx);
    const missing: number[] = [];
    for (let l = from; l <= end; l++) if (!file.lines.has(l)) missing.push(l);

    if (missing.length === 0) {
      let hidden = 0;
      for (let l = from; l <= end; l++) if (!visible(l)) hidden++;
      const summary = `${file.path} lines ${from}-${end}${file.total ? ` of ${file.total}` : ""}`;
      const { ref } = file;
      if (hidden === 0)
        return {
          action: "visible",
          items: this.assemble(file, from, end),
          summary,
          ref,
          times: ++file.repeats,
        };
      const most = ctx.fit ? ctx.fit(this.numbered(file, from, end)) : Infinity;
      const to = Math.min(end, from + Math.max(1, most) - 1);
      return {
        action: "reuse",
        items: this.assemble(file, from, to, ctx.callId, end),
        summary:
          to < end
            ? `${file.path} lines ${from}-${to}${file.total ? ` of ${file.total}` : ""}`
            : summary,
        ref,
      };
    }

    // one gap at either end of what the model can still see: read only the gap
    const first = missing[0];
    const last = missing[missing.length - 1];
    const contiguous = last - first + 1 === missing.length;
    const knownFrom = first === from ? last + 1 : from;
    const knownTo = first === from ? end : first - 1;
    const known = end - from + 1 - missing.length;
    let shown = contiguous && (first === from || last === end) && known >= 15;
    for (let l = knownFrom; shown && l <= knownTo; l++) shown = visible(l);
    if (!shown) return { action: "run" };
    return {
      action: "narrow",
      startLine: first,
      endLine: last,
      known: [knownFrom, knownTo],
      ref: file.ref,
    };
  }

  /**
   * A block read by name can cover lines the model was just given by number. A long stretch of
   * those at its start or end is replaced by a pointer to them; short ones are not worth it.
   */
  withoutShown(
    args: any,
    version: string,
    items: ContextItem[],
    ctx: Pick<CallContext, "visible">,
  ): { items: ContextItem[]; left: number } {
    const file = this.files.get(normalizePathArg(String(args?.filepath ?? "")));
    const range = readRange(items);
    if (!file || !range || file.version !== version || items.length !== 1)
      return { items, left: 0 };
    const visible = (l: number) => seen(file.shown.get(l), ctx);
    let from = range.first;
    while (from <= range.last && visible(from)) from++;
    let to = range.last;
    while (to >= from && visible(to)) to--;
    const hidden = (a: number, b: number) =>
      b - a + 1 >= MIN_POINTER_LINES ? ([a, b] as const) : undefined;
    // the first line stays: it says what the block is
    const head = hidden(range.first + 1, from - 1);
    const tail = to >= from ? hidden(to + 1, range.last) : undefined;
    if (!head && !tail) return { items, left: 0 };
    const out: string[] = [];
    for (const l of items[0].content.split("\n")) {
      const n = Number(/^\s*(\d+)\| /.exec(l)?.[1] ?? NaN);
      const gap = [head, tail].find((g) => g && n >= g[0] && n <= g[1]);
      if (!gap) out.push(l);
      else if (n === gap[0])
        out.push(
          `[lines ${gap[0]}-${gap[1]}: already returned above, unchanged]`,
        );
    }
    return {
      items: [{ ...items[0], content: out.join("\n") }],
      left: [head, tail].reduce((k, g) => k + (g ? g[1] - g[0] + 1 : 0), 0),
    };
  }

  /**
   * Lines of a file, and results as a whole, are in the conversation under this id from now on: the
   * record that took the place of the calls that had brought them.
   */
  carriedBy(
    id: string,
    refs: Iterable<string>,
    path?: string,
    lines?: Iterable<number>,
  ) {
    const file = path !== undefined && this.files.get(normalizePathArg(path));
    if (file) for (const l of lines ?? []) file.shown.set(l, id);
    const all = new Set(refs);
    for (const e of this.entries.values()) if (all.has(e.ref)) e.callId = id;
  }

  private numbered(file: FileLines, from: number, to: number): string[] {
    const width = String(to).length;
    const body: string[] = [];
    for (let l = from; l <= to; l++)
      body.push(
        `${String(l).padStart(width, " ")}| ${file.lines.get(l) ?? ""}`,
      );
    return body;
  }

  /** The kept lines in exactly the form read_file returns them. */
  private assemble(
    file: FileLines,
    from: number,
    to: number,
    callId?: string,
    /** How far was asked for, if that is further. */
    asked = to,
  ): ContextItem[] {
    const body = this.numbered(file, from, to);
    if (callId) for (let l = from; l <= to; l++) file.shown.set(l, callId);
    return [
      {
        name: file.name,
        description: `${file.path} (lines ${from}-${to})`,
        content: `${body.join("\n")}\n[lines ${from}-${to}${file.total ? ` of ${file.total}` : ""}${asked > to ? `; output cut to fit the context budget. Continue with startLine=${to + 1}` : ""}]`,
        uri: file.uri,
      },
    ];
  }

  /** Keeps a successful result. Returns whether it told the model anything it did not know. */
  record(
    tool: string,
    args: any,
    version: string | undefined,
    items: ContextItem[],
    ctx: Pick<CallContext, "epoch" | "now" | "callId"> & {
      ref: string;
      repo?: string;
    },
  ): { novel: boolean; summary: string } {
    const summary = summarizeResult(tool, args, items);
    const facts = factsOf(tool, items, version ?? "");
    let fresh = 0;
    for (const f of facts) if (!this.facts.has(f)) fresh++;
    const novel = fresh > 0 || facts.size === 0;
    if (this.facts.size + facts.size > MAX_FACTS) this.facts.clear();
    for (const f of facts) this.facts.add(f);
    // without a version it cannot answer the same call again, but it can be looked up by its id
    const key =
      version === undefined ? `kept:${ctx.ref}` : operationKey(tool, args);
    this.drop(key);
    const size = items.reduce((n, i) => n + i.content.length, 0);
    this.entries.set(key, {
      key,
      tool,
      version: version ?? "",
      items,
      summary,
      commit:
        tool === T.GitShow
          ? /^commit ([0-9a-f]{7,64})/m.exec(text(items))?.[1]
          : undefined,
      at: ctx.now,
      ref: ctx.ref,
      args: args ?? {},
      repo: ctx.repo,
      callId: ctx.callId,
      epoch: ctx.epoch,
      repeats: 0,
    });
    this.chars += size;
    while (this.entries.size > MAX_ENTRIES || this.chars > MAX_CHARS) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined || oldest === key) break;
      this.drop(oldest);
    }
    if (FILE_TOOLS.has(tool) && version !== undefined)
      this.recordLines(args, version, items, ctx);
    return { novel, summary };
  }

  private recordLines(
    args: any,
    version: string,
    items: ContextItem[],
    {
      epoch,
      now,
      callId,
      ref,
    }: Pick<CallContext, "epoch" | "now" | "callId"> & { ref: string },
  ) {
    const range = readRange(items);
    if (!range || typeof args?.filepath !== "string") return;
    const p = normalizePathArg(args.filepath);
    let file = this.files.get(p);
    if (!file || file.version !== version) {
      file = {
        version,
        path: range.path,
        name: items[0].uri?.value.split("/").pop() ?? range.path,
        uri: items[0].uri,
        lines: new Map(),
        at: now,
        epoch,
        ref,
        shown: new Map(),
        repeats: 0,
      };
    }
    file.epoch = epoch;
    file.ref = ref;
    file.at = now;
    file.repeats = 0; // it returned something, so asking for this file was not idle
    file.total = range.total ?? file.total;
    for (const l of items[0].content.split("\n")) {
      const m = /^\s*(\d+)\| ?(.*)$/.exec(l);
      if (!m || / …\[line cut\]$/.test(m[2])) continue;
      const n = Number(m[1]);
      if (n < range.first || n > range.last) continue;
      file.lines.set(n, m[2]);
      if (callId) file.shown.set(n, callId);
    }
    this.files.delete(p);
    this.files.set(p, file);
    while (this.files.size > MAX_FILES) {
      const oldest = this.files.keys().next().value;
      if (oldest === undefined) break;
      this.files.delete(oldest);
    }
  }

  /** It does not hold any more. */
  forget(entry: EvidenceEntry) {
    this.drop(entry.key);
    if (FILE_TOOLS.has(entry.tool))
      this.files.delete(normalizePathArg(String(entry.args.filepath ?? "")));
  }

  private drop(key: string) {
    const e = this.entries.get(key);
    if (!e) return;
    this.chars -= e.items.reduce((n, i) => n + i.content.length, 0);
    this.entries.delete(key);
  }

  clear() {
    this.entries.clear();
    this.files.clear();
    this.facts.clear();
    this.chars = 0;
  }
}
