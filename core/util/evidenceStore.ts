import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import type { ContextItem, IDE } from "..";
import { isSecurityConcern } from "../indexing/ignore";
import { redactSecretText } from "../tools/memory/memoryStore";
import { BuiltInToolNames as T } from "../tools/builtIn";
import type { TestResult } from "../tools/verification/testResult";
import { KEPT_ON_DISK, scopeOf, versionKey } from "./evidence";
import { getTasksFolderPath } from "./paths";
import { evidenceVersion } from "./workspaceVersion";

/**
 * What the read-only tools returned for a task, next to its ledger: `<task>.evidence`. It is there so
 * that a task that is taken up after a restart does not have to look everything up again.
 *
 * Only what may be on the disk: search results, outlines, graph and Git lookups with what looks like
 * a secret replaced, and the counts and failures of test runs. Not the text of files (it is in the
 * files), not what commands, checks, custom tools, MCP servers or the web returned, and nothing that
 * names a file that may hold credentials.
 *
 * What a result depends on is kept with it as hashes, and compared before it is used.
 */
const SCHEMA = 1;
const MAX = {
  entries: 40,
  /** Characters of one result; a longer one is not kept, half of it would say something else. */
  entry: 24_000,
  all: 320_000,
  deps: 80,
  age: 14 * 24 * 60 * 60 * 1000,
};
const ID = /^[\w-]{1,80}$/;
const REF = /^E\d{1,6}$/;

/** Another file can come to be part of the answer; that its own files are the same does not show it. */
const OPEN = new Set<string>([
  T.GrepSearch,
  T.FileGlobSearch,
  T.LSTool,
  T.CodebaseTool,
  T.FindReferences,
  T.GetImplementations,
  T.GetCallHierarchy,
  T.ProjectMap,
  T.DependencyGraph,
  T.FindTests,
]);

/** As the registry of the conversation has it. */
export interface KeptResult {
  ref: string;
  tool: string;
  args: Record<string, unknown>;
  items: ContextItem[];
  summary: string;
  at: number;
  repo?: string;
  /** Files it is about besides those it names: what a test run was to check. */
  files?: string[];
}

interface Stored {
  ref: string;
  tool: string;
  args: Record<string, unknown>;
  content: string;
  summary: string;
  at: number;
  repo?: string;
  /** Hash of `content`: a file that was damaged or edited is noticed. */
  hash: string;
  /** Of the Git state, where it depends on it. */
  version?: string;
  /** Files it names, by address, with the hash of each; "-" when it was gone or changed meanwhile. */
  deps: Record<string, string>;
  /** It names more files than are kept track of. */
  more?: boolean;
}

export type Standing =
  /** What it depends on is as it was. */
  | "same"
  /** The files it names are; whether another one would be in it now is not known. */
  | "its-files"
  | "changed"
  /** There is nothing to compare. */
  | "unknown";
export interface KeptState {
  ref: string;
  standing: Standing;
  /** Paths from the workspace folder. */
  changed: string[];
}

const hashOf = (text: string | Buffer) =>
  createHash("sha256").update(text).digest("hex").slice(0, 20);

function fileOf(workspace: string, task: string): string {
  if (!ID.test(workspace) || !ID.test(task)) throw new Error("invalid id");
  return path.join(getTasksFolderPath(), workspace, `${task}.evidence`);
}

const asPath = (dir: string) => {
  try {
    return dir.startsWith("file:") ? fileURLToPath(dir) : dir;
  } catch {
    return dir;
  }
};

function readStore(file: string, now: number): Stored[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  try {
    const all = JSON.parse(raw);
    // of another version: what it means is not known, and it can all be looked up again
    if (all?.schema !== SCHEMA || !Array.isArray(all.entries)) return [];
    return (all.entries as Stored[]).filter(
      (e) =>
        REF.test(e?.ref) &&
        KEPT_ON_DISK.has(e.tool) &&
        typeof e.content === "string" &&
        hashOf(e.content) === e.hash &&
        now - e.at < MAX.age &&
        !!e.deps &&
        typeof e.deps === "object",
    );
  } catch {
    // for a look at it; what was in there is collected again when it is needed
    try {
      fs.renameSync(file, `${file}.unreadable`);
    } catch {
      /* leave it */
    }
    return [];
  }
}

/** The failures and counts of a run, without what it printed. */
function testSummary(r: TestResult): string {
  const line = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 240);
  return [
    `${line(r.command)}: ${r.status}${r.exitCode !== null ? ` (exit ${r.exitCode})` : ""}`,
    Object.entries(r.counts)
      .filter(([, n]) => typeof n === "number")
      .map(([k, n]) => `${k} ${n}`)
      .join(", "),
    ...r.failures
      .slice(0, 12)
      .map(
        (f) =>
          `- ${line(f.name ?? f.file ?? "a file that could not be run")}: ${line(f.message ?? "")}`,
      ),
    ...(r.moreFailures > 0 ? [`and ${r.moreFailures} more`] : []),
    "(what the run printed is not kept)",
  ]
    .filter(Boolean)
    .join("\n");
}

/** The text of a result as it may be on the disk; undefined when it may not. */
function safeText(r: KeptResult): string | undefined {
  if (r.tool === T.RunTests) {
    const result = r.items.find((i) => i.testResult)?.testResult;
    return result && redactSecretText(testSummary(result));
  }
  const text = r.items
    .filter((i) => !i.hidden)
    .map((i) => i.content)
    .join("\n\n");
  if (!text || text.length > MAX.entry) return undefined;
  // the hash of a commit looks like a key; its beginning is enough to name it
  return redactSecretText(
    /^git_/.test(r.tool)
      ? text.replace(/\b([0-9a-f]{12})[0-9a-f]{28}\b/g, "$1")
      : text,
  );
}

const PATH =
  /(?:^|[\s"'`(\[:,=])((?:\.{0,2}\/)?(?:[\w@.()[\]$+-]+\/)*[\w@.$+-]+\.[A-Za-z]\w{0,9})/gm;

/** The files a result names, found under the folders of the workspace. */
function filesNamed(text: string, roots: string[]) {
  const found = new Set<string>();
  const tried = new Set<string>();
  for (const [, raw] of text.matchAll(PATH)) {
    const name = raw
      .replace(/^\.\//, "")
      .replace(/^[ab]\/(?=.*\/)/, (p) => (/^diff --git /m.test(text) ? "" : p));
    if (tried.has(name) || tried.size > 600) continue;
    tried.add(name);
    for (const root of roots) {
      const full = path.resolve(root, name);
      if (full !== root && !full.startsWith(root + path.sep)) continue;
      if (fs.statSync(full, { throwIfNoEntry: false })?.isFile()) {
        found.add(full);
        break;
      }
    }
  }
  return [...found];
}

function print(file: string, notAfter = Infinity): string {
  try {
    if (fs.statSync(file).mtimeMs > notAfter) return "-";
    return hashOf(fs.readFileSync(file));
  } catch {
    return "-";
  }
}

/** Keeps results of a task. What must not or cannot be kept is left out, without an error. */
export async function keepResults(
  ide: IDE,
  workspace: string,
  task: string,
  results: KeptResult[],
  now = Date.now(),
): Promise<{ kept: string[] }> {
  const file = fileOf(workspace, task);
  const roots = (await ide.getWorkspaceDirs()).map(asPath);
  const git = await evidenceVersion(ide);
  const fresh: Stored[] = [];
  for (const r of results) {
    if (!REF.test(r.ref) || !KEPT_ON_DISK.has(r.tool)) continue;
    // a search for a password is as good as the password
    const args = JSON.stringify(r.args ?? {});
    if (args.length > 2000 || redactSecretText(args) !== args)
      if (!/^git_/.test(r.tool)) continue;
    const content = safeText(r);
    if (!content) continue;
    const named = [
      ...new Set(
        [r.args?.filepath, r.args?.path, r.args?.file, r.args?.files, r.files]
          .flat()
          .filter((x): x is string => typeof x === "string"),
      ),
    ];
    const files = filesNamed(`${named.join("\n")}\n${content}`, [
      ...roots,
      ...(r.repo ? [r.repo] : []),
    ]);
    if ([...files, ...named].some((f) => isSecurityConcern(f))) continue;
    // also one that is named and not there any more
    if (/(^|[\s/"'])\.env(\.\w+)?\b/m.test(content)) continue;
    const scope = scopeOf(r.tool, r.args);
    const ofGit = scope && /^git-/.test(scope);
    const tree = scope === "git-tree";
    fresh.push({
      ref: r.ref,
      tool: r.tool,
      args: r.args ?? {},
      content,
      summary: redactSecretText(r.summary).slice(0, 300),
      at: r.at,
      ...(r.repo && { repo: r.repo }),
      hash: hashOf(content),
      ...(ofGit && {
        version: versionKey(
          scope,
          tree ? { ...git, workspace: 0 } : git,
          undefined,
          r.repo,
        ),
      }),
      // a commit is what it is, whatever became of its files
      deps:
        ofGit && !tree
          ? {}
          : Object.fromEntries(
              files.slice(0, MAX.deps).map((f) => [f, print(f, r.at)]),
            ),
      ...(files.length > MAX.deps && { more: true }),
    });
  }
  if (fresh.length === 0) return { kept: [] };
  const refs = new Set(fresh.map((e) => e.ref));
  const same = new Set(fresh.map((e) => `${e.tool} ${JSON.stringify(e.args)}`));
  // the latest answer to a question takes the place of the one before
  let entries = [
    ...readStore(file, now).filter(
      (e) =>
        !refs.has(e.ref) && !same.has(`${e.tool} ${JSON.stringify(e.args)}`),
    ),
    ...fresh,
  ].slice(-MAX.entries);
  let size = entries.reduce((n, e) => n + e.content.length, 0);
  while (size > MAX.all) size -= entries.shift()!.content.length;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ schema: SCHEMA, task, entries }), {
    mode: 0o600,
  });
  fs.renameSync(tmp, file);
  entries = entries.filter((e) => refs.has(e.ref));
  return { kept: entries.map((e) => e.ref) };
}

async function standingOf(
  ide: IDE,
  entries: Stored[],
): Promise<Map<string, KeptState>> {
  const git = await evidenceVersion(ide);
  const roots = (await ide.getWorkspaceDirs()).map(asPath);
  const short = (f: string) => {
    const root = roots.find((r) => f.startsWith(r + path.sep));
    return (root ? path.relative(root, f) : path.basename(f))
      .split(path.sep)
      .join("/");
  };
  const prints = new Map<string, string>();
  const out = new Map<string, KeptState>();
  for (const e of entries) {
    const changed = Object.entries(e.deps)
      .filter(([f, was]) => {
        // only files of this workspace are looked at, whatever the store says
        if (
          ![...roots, ...(git.repos ?? []).map((r) => r.root)].some((r) =>
            f.startsWith(r + path.sep),
          )
        )
          return true;
        if (!prints.has(f)) prints.set(f, print(f));
        return was === "-" || prints.get(f) !== was;
      })
      .map(([f]) => short(f));
    const scope = scopeOf(e.tool, e.args);
    const moved =
      e.version !== undefined &&
      !!scope &&
      versionKey(
        scope,
        scope === "git-tree" ? { ...git, workspace: 0 } : git,
        undefined,
        e.repo,
      ) !== e.version;
    const nothing = e.version === undefined && Object.keys(e.deps).length === 0;
    out.set(e.ref, {
      ref: e.ref,
      changed: moved ? ["the Git state", ...changed] : changed,
      standing:
        moved || changed.length > 0
          ? "changed"
          : nothing
            ? "unknown"
            : OPEN.has(e.tool) || e.more || scope === "git-tree"
              ? "its-files"
              : "same",
    });
  }
  return out;
}

/** What is kept of a task, compared with the files and repositories as they are now. */
export async function checkResults(
  ide: IDE,
  workspace: string,
  task: string,
  now = Date.now(),
): Promise<KeptState[]> {
  const entries = readStore(fileOf(workspace, task), now);
  return entries.length > 0
    ? [...(await standingOf(ide, entries)).values()]
    : [];
}

export async function loadResult(
  ide: IDE,
  workspace: string,
  task: string,
  ref: string,
  now = Date.now(),
): Promise<(KeptResult & KeptState) | undefined> {
  const e = readStore(fileOf(workspace, task), now).find((x) => x.ref === ref);
  if (!e) return undefined;
  const state = (await standingOf(ide, [e])).get(ref)!;
  return {
    ...state,
    tool: e.tool,
    args: e.args,
    items: [{ name: e.tool, description: e.summary, content: e.content }],
    summary: e.summary,
    at: e.at,
    repo: e.repo,
  };
}

export function dropResults(workspace: string, task: string): void {
  for (const end of ["", ".unreadable"])
    fs.rmSync(`${fileOf(workspace, task)}${end}`, { force: true });
}
