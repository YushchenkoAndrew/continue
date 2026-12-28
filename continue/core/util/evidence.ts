import { ContextItem } from "..";
import { BuiltInToolNames as T } from "../tools/builtIn";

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
  /** commits and refs */
  | "git-history"
  /** commits, refs, index and working tree */
  | "git-tree";

/** The current versions, as the core reports them (see workspaceVersion.ts). */
export interface EvidenceVersion {
  workspace: number;
  gitHead: string;
  gitIndex: string;
  /** Changes made outside the editor are noticed too; otherwise results only count for a while. */
  watched: boolean;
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
]);
const GIT_HISTORY = new Set<string>([
  T.GitLog,
  T.GitShow,
  T.GitBranches,
  T.GitFileHistory,
  T.GitSearchCommits,
]);
const GIT_TREE = new Set<string>([T.GitStatus, T.ViewDiff]);

/** What a call's result depends on, or undefined when results must never be reused. */
export function scopeOf(tool: string, args: any): VersionScope | undefined {
  if (FILE_TOOLS.has(tool)) return "file";
  if (WORKSPACE_TOOLS.has(tool)) return "workspace";
  if (GIT_HISTORY.has(tool)) return "git-history";
  if (GIT_TREE.has(tool)) return "git-tree";
  if (tool === T.GitDiff || tool === T.GitChangedFiles)
    return args?.from && args?.to ? "git-history" : "git-tree";
  if (tool === T.GitBlame) return args?.rev ? "git-history" : "git-tree";
  return undefined;
}

/** Results without a watcher are only trusted this long. */
const UNWATCHED_TTL_MS = 60_000;

export function versionKey(
  scope: VersionScope,
  v: EvidenceVersion,
  fileFp?: string,
): string {
  switch (scope) {
    case "file":
      return `f:${fileFp ?? "?"}`;
    case "workspace":
      return `w:${v.workspace}|${v.gitHead}`;
    case "git-history":
      return `h:${v.gitHead}`;
    case "git-tree":
      return `t:${v.workspace}|${v.gitHead}|${v.gitIndex}`;
  }
}

// --------------------------------------------------------------- fingerprints

const DEFAULTS: Record<string, Record<string, unknown>> = {
  [T.GitLog]: { limit: 20, skip: 0, ref: "HEAD", all_branches: false },
  [T.GitShow]: { rev: "HEAD", patch: false },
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
  const status = /^Status: (.+)$/m.exec(content)?.[1];
  if (tool === T.ReadSymbol && status)
    return `${clip(String(args?.symbol), 60)} in ${args?.filepath}: ${clip(status, 110)}`;
  if (tool === T.FileOutline)
    return `outline of ${args?.filepath}${args?.query ? ` for "${clip(String(args.query), 40)}"` : ""}`;
  if (tool === T.GrepSearch || tool === T.FileGlobSearch) {
    const q = clip(String(args?.query ?? args?.pattern ?? ""), 60);
    const files = [...searchedFiles(content).keys()];
    if (tool === T.GrepSearch && files.length > 0)
      return `"${q}": in ${files.length} file${files.length > 1 ? "s" : ""}: ${files.slice(0, 4).join(", ")}${files.length > 4 ? ", …" : ""}`;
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
    const l = raw.trim();
    if (/^\.\/\S/.test(l)) file = l;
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
  /** Context epoch the result was last put in front of the model in. */
  epoch: string;
  /** Times it was asked for again in this epoch. */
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
  /** When its lines were last read from the file. */
  at: number;
  /** Lines the model has been given in `epoch`. */
  shown: Set<number>;
  repeats: number;
}

export type EvidenceDecision =
  /** Nothing known answers this: run it. */
  | { action: "run" }
  /** Known and unchanged: hand the kept result back without running anything. */
  | { action: "reuse"; items: ContextItem[]; summary: string }
  /** Known, unchanged and already handed back: do not repeat it again. */
  | { action: "block"; summary: string; times: number }
  /** Part of the range is known: only read the rest. */
  | {
      action: "narrow";
      startLine: number;
      endLine: number;
      known: [number, number];
    };

export interface CallContext {
  /** Changes when earlier results stop being visible to the model (new request, compaction). */
  epoch: string;
  /** A loop was detected: repeats are refused at once instead of being answered again. */
  strict?: boolean;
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

export class EvidenceRegistry {
  private entries = new Map<string, EvidenceEntry>();
  private files = new Map<string, FileLines>();
  private facts = new Set<number>();
  private chars = 0;

  /** A successful result for this question exists, whatever its version. */
  has(tool: string, args: any): EvidenceEntry | undefined {
    return this.entries.get(operationKey(tool, args));
  }

  list(): EvidenceEntry[] {
    return [...this.entries.values()];
  }

  decide(
    tool: string,
    args: any,
    version: string,
    ctx: CallContext,
  ): EvidenceDecision {
    let entry = this.entries.get(operationKey(tool, args));
    if (entry && entry.at < (ctx.freshSince ?? 0)) {
      this.drop(entry.key);
      entry = undefined;
    }
    const usable =
      entry &&
      entry.version === version &&
      (ctx.watched ||
        version.startsWith("f:") ||
        ctx.now - entry.at < UNWATCHED_TTL_MS);
    if (entry && usable) {
      if (entry.epoch !== ctx.epoch) {
        entry.epoch = ctx.epoch;
        entry.repeats = 0;
      }
      entry.repeats++;
      return entry.repeats === 1 && !ctx.strict
        ? { action: "reuse", items: entry.items, summary: entry.summary }
        : { action: "block", summary: entry.summary, times: entry.repeats };
    }
    if (entry && entry.version !== version) this.drop(entry.key);
    if (LINE_READS.has(tool)) return this.decideRange(args, version, ctx);
    return { action: "run" };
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
      return { action: "run" };
    }
    const from = Math.max(1, Number(args?.startLine) || 1);
    const askedEnd = Number(args?.endLine) || undefined;
    const end = Math.min(askedEnd ?? Infinity, file.total ?? Infinity);
    if (!Number.isFinite(end) || end < from) return { action: "run" };

    if (file.epoch !== ctx.epoch) {
      file.epoch = ctx.epoch;
      file.shown = new Set();
      file.repeats = 0;
    }
    const missing: number[] = [];
    for (let l = from; l <= end; l++) if (!file.lines.has(l)) missing.push(l);

    if (missing.length === 0) {
      let hidden = 0;
      for (let l = from; l <= end; l++) if (!file.shown.has(l)) hidden++;
      const summary = `${file.path} lines ${from}-${end}${file.total ? ` of ${file.total}` : ""}`;
      if (hidden === 0) {
        file.repeats++;
        if (file.repeats > 1 || ctx.strict)
          return { action: "block", summary, times: file.repeats };
      }
      return {
        action: "reuse",
        items: this.assemble(file, from, end),
        summary,
      };
    }

    // one gap at either end of what the model can still see: read only the gap
    const first = missing[0];
    const last = missing[missing.length - 1];
    const contiguous = last - first + 1 === missing.length;
    const knownFrom = first === from ? last + 1 : from;
    const knownTo = first === from ? end : first - 1;
    const known = end - from + 1 - missing.length;
    let visible = contiguous && (first === from || last === end) && known >= 15;
    for (let l = knownFrom; visible && l <= knownTo; l++)
      visible = file.shown.has(l);
    if (!visible) return { action: "run" };
    return {
      action: "narrow",
      startLine: first,
      endLine: last,
      known: [knownFrom, knownTo],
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
    ctx: Pick<CallContext, "epoch">,
  ): { items: ContextItem[]; left: number } {
    const file = this.files.get(normalizePathArg(String(args?.filepath ?? "")));
    const range = readRange(items);
    if (
      !file ||
      !range ||
      file.version !== version ||
      file.epoch !== ctx.epoch ||
      items.length !== 1
    )
      return { items, left: 0 };
    let from = range.first;
    while (from <= range.last && file.shown.has(from)) from++;
    let to = range.last;
    while (to >= from && file.shown.has(to)) to--;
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

  /** The kept lines in exactly the form read_file returns them. */
  private assemble(file: FileLines, from: number, to: number): ContextItem[] {
    const width = String(to).length;
    const body: string[] = [];
    for (let l = from; l <= to; l++) {
      file.shown.add(l);
      body.push(
        `${String(l).padStart(width, " ")}| ${file.lines.get(l) ?? ""}`,
      );
    }
    return [
      {
        name: file.name,
        description: `${file.path} (lines ${from}-${to})`,
        content: `${body.join("\n")}\n[lines ${from}-${to}${file.total ? ` of ${file.total}` : ""}]`,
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
    ctx: Pick<CallContext, "epoch" | "now">,
  ): { novel: boolean; summary: string } {
    const summary = summarizeResult(tool, args, items);
    const facts = factsOf(tool, items, version ?? "");
    let fresh = 0;
    for (const f of facts) if (!this.facts.has(f)) fresh++;
    const novel = fresh > 0 || facts.size === 0;
    if (this.facts.size + facts.size > MAX_FACTS) this.facts.clear();
    for (const f of facts) this.facts.add(f);
    if (version === undefined) return { novel, summary };

    const key = operationKey(tool, args);
    this.drop(key);
    const size = items.reduce((n, i) => n + i.content.length, 0);
    this.entries.set(key, {
      key,
      tool,
      version,
      items,
      summary,
      at: ctx.now,
      epoch: ctx.epoch,
      repeats: 0,
    });
    this.chars += size;
    while (this.entries.size > MAX_ENTRIES || this.chars > MAX_CHARS) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined || oldest === key) break;
      this.drop(oldest);
    }
    if (FILE_TOOLS.has(tool)) this.recordLines(args, version, items, ctx);
    return { novel, summary };
  }

  private recordLines(
    args: any,
    version: string,
    items: ContextItem[],
    { epoch, now }: Pick<CallContext, "epoch" | "now">,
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
        shown: new Set(),
        repeats: 0,
      };
    }
    if (file.epoch !== epoch) {
      file.epoch = epoch;
      file.shown = new Set();
    }
    file.at = now;
    file.repeats = 0; // it returned something, so asking for this file was not idle
    file.total = range.total ?? file.total;
    for (const l of items[0].content.split("\n")) {
      const m = /^\s*(\d+)\| ?(.*)$/.exec(l);
      if (!m || / …\[line cut\]$/.test(m[2])) continue;
      const n = Number(m[1]);
      if (n < range.first || n > range.last) continue;
      file.lines.set(n, m[2]);
      file.shown.add(n);
    }
    this.files.delete(p);
    this.files.set(p, file);
    while (this.files.size > MAX_FILES) {
      const oldest = this.files.keys().next().value;
      if (oldest === undefined) break;
      this.files.delete(oldest);
    }
  }

  /** Older messages were condensed: seeing something again is news to the model. */
  forgetNovelty() {
    this.facts.clear();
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
