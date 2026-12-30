import {
  FileChange,
  GitRepo,
  GitUserError,
  LOG_FORMAT,
  ResolvedRepo,
  lfsFiltersSkipped,
  LogEntry,
  UNTRUSTED_NOTE,
  WorkspaceIde,
  assertSafeDate,
  assertSafeRev,
  canonicalPath,
  clampInt,
  clean,
  redactKeyLines,
  isNoisyPath,
  isSecretPath,
  mergeChanges,
  parseBlamePorcelain,
  parseLog,
  parseNameStatusZ,
  parseNumstatZ,
  parseStatusV2,
  repoRelativePath,
  resolveRepo,
  runGit,
  safeText,
  short,
} from "./gitCore";
import { headOf, isShallow, operationOf } from "./head";
import * as path from "node:path";

/**
 * The operations behind the git_* tools and the @git / @commits providers. Every function
 * returns compact text (not raw terminal output) and is bounded in size. Nothing here changes the
 * repository, its index, its history or its remotes (see gitCore for how that is enforced).
 */

export const LIMITS = {
  /** characters of patch text per call */
  patchChars: 40_000,
  /** lines of patch per file */
  patchLinesPerFile: 300,
  /** files that get a patch in one call */
  patchFiles: 25,
  /** changes up to this many lines are shown without being asked for */
  smallPatchLines: 80,
  /** files listed in one call */
  listFiles: 80,
  /** commits per page */
  maxCommits: 100,
  /** characters of a commit message body shown */
  bodyChars: 1500,
  blameLines: 200,
};

type Args = Record<string, unknown>;

async function open(ide: WorkspaceIde, args: Args) {
  const repo = await resolveRepo(ide, args.repo, args.path);
  return { repo, dirs: repo.dirs };
}

/** `path` as a filter: nothing when it is missing or names the repository itself. */
function pathFilter(
  repo: ResolvedRepo,
  dirs: string[],
  input: unknown,
): string | undefined {
  if (input === undefined || input === null || input === "") return undefined;
  if (typeof input === "string") {
    const p = input.trim();
    const names = [repo.root, repo.workspaceDir].map((b) =>
      canonicalPath(path.resolve(b, p)),
    );
    if (p === "." || names.includes(repo.root)) return undefined;
  }
  return repoRelativePath(repo, dirs, input);
}

const LFS_NOTE =
  "(note: Git LFS filters are not run for read-only inspection, so files tracked by LFS can be listed as modified)";

function header(repo: ResolvedRepo): string {
  const why = repo.chosenBy ? ` · chosen by ${repo.chosenBy}` : "";
  const more = repo.others.length
    ? ` · other repositories in the workspace: ${repo.others.join(", ")} (pass repo=<name>)`
    : "";
  const wt = repo.isLinkedWorktree ? " · linked worktree" : "";
  // on every result, so that results of different repositories or commits cannot be mistaken
  const { commit, branch } = headOf(repo.root);
  const head = commit
    ? ` · HEAD ${short(commit)}${branch ? ` (${clean(branch, 100)})` : " (detached)"}`
    : "";
  return `repo: ${repo.name} at ${clean(repo.root, 300)}${head}${wt}${why}${more}\n${UNTRUSTED_NOTE}`;
}

/** A filtered log does not begin with HEAD, which looks like a contradiction to `git_show HEAD`. */
function notHeadNote(
  repo: ResolvedRepo,
  entries: LogEntry[],
  q: LogQuery,
): string {
  const { commit } = headOf(repo.root);
  if (!commit || !entries.length || q.skip > 0 || entries[0].hash === commit)
    return "";
  const listed = entries.some((e) => e.hash === commit);
  return `(the first commit here is not HEAD: ${
    listed
      ? "the list is sorted by date"
      : "HEAD is not among the commits that match"
  }; git_show without rev shows HEAD ${short(commit)})\n`;
}

const optBool = (v: unknown, def: boolean): boolean =>
  typeof v === "boolean"
    ? v
    : typeof v === "string"
      ? v.toLowerCase() === "true"
      : def;

async function hasHead(repo: GitRepo): Promise<boolean> {
  try {
    await runGit(["rev-parse", "--verify", "--quiet", "HEAD"], {
      cwd: repo.root,
      timeoutMs: 5000,
    });
    return true;
  } catch {
    return false;
  }
}

/** A revision resolved to the full hash of a commit (tags are peeled), or a clear error. */
async function resolveCommit(
  repo: GitRepo,
  rev: unknown,
  label = "revision",
): Promise<string> {
  const safe = assertSafeRev(rev, label);
  try {
    const { stdout } = await runGit(
      ["rev-parse", "--verify", "--quiet", `${safe}^{commit}`],
      {
        cwd: repo.root,
        timeoutMs: 5000,
      },
    );
    const h = stdout.trim();
    if (/^[0-9a-f]{40,64}$/.test(h)) return h;
  } catch {
    /* falls through */
  }
  throw new GitUserError(`${label} not found: ${safe}`);
}

// ---------------------------------------------------------------------------------------------
// status

export async function gitStatus(
  ide: WorkspaceIde,
  args: Args,
): Promise<string> {
  const { repo } = await open(ide, args);
  return statusReport(repo, optBool(args.untracked, true));
}

/** The status of `repo`, optionally of one file or folder (`only`, repository-relative). */
async function statusReport(
  repo: ResolvedRepo,
  untracked: boolean,
  only?: string,
): Promise<string> {
  const { stdout, truncated } = await runGit(
    [
      "status",
      "--porcelain=v2",
      "--branch",
      "-z",
      `--untracked-files=${untracked ? "normal" : "no"}`,
      "--ignore-submodules=dirty",
      ...(only ? ["--", only] : []),
    ],
    { cwd: repo.root, maxBytes: 1_000_000 },
  );
  const st = parseStatusV2(stdout);
  const initial = !st.oid || st.oid === "(initial)";
  let headLine = "no commits yet";
  if (!initial) {
    try {
      const { stdout: l } = await runGit(["log", "-1", "--format=%s"], {
        cwd: repo.root,
        timeoutMs: 5000,
      });
      headLine = `${short(st.oid!)} ${clean(l.trim(), 120)}`;
    } catch {
      headLine = short(st.oid!);
    }
  }
  const detached = st.head === "(detached)";
  const lines = [header(repo)];
  lines.push(
    `current branch: ${detached ? "(detached HEAD)" : (st.head ?? "?")}` +
      (st.upstream
        ? ` · upstream ${st.upstream} (ahead ${st.ahead ?? 0}, behind ${st.behind ?? 0}; as of the last fetch, nothing was contacted)`
        : detached
          ? ""
          : " · no upstream"),
  );
  const begun = operationOf(repo.root);
  if (begun) lines.push(`in progress: ${begun}, not finished or aborted yet`);
  lines.push(`HEAD: ${headLine}`);
  const section = (title: string, items: string[]) => {
    if (!items.length) return;
    const cap = 60;
    lines.push(`${title} (${items.length}):`);
    for (const i of items.slice(0, cap)) lines.push(`  ${i}`);
    if (items.length > cap) lines.push(`  … ${items.length - cap} more`);
  };
  const fmt = (e: { code: string; path: string; from?: string }) =>
    `${e.code} ${e.from ? `${clean(e.from, 200)} -> ` : ""}${clean(e.path, 200)}`;
  section(
    "conflicts",
    st.conflicts.map((p) => `U ${clean(p, 200)}`),
  );
  section("staged", st.staged.map(fmt));
  section("modified, not staged", st.unstaged.map(fmt));
  section(
    "untracked",
    st.untracked.map((p) => clean(p, 200)),
  );
  const clean0 =
    !st.staged.length &&
    !st.unstaged.length &&
    !st.untracked.length &&
    !st.conflicts.length;
  if (only) lines.push(`(limited to ${clean(only, 200)})`);
  lines.push(
    clean0
      ? "summary: working tree clean"
      : `summary: ${st.staged.length} staged, ${st.unstaged.length} modified, ${st.untracked.length} untracked, ${st.conflicts.length} conflicted`,
  );
  if (truncated) lines.push("(status output was cut at 1 MB)");
  if (await lfsFiltersSkipped(repo.root)) lines.push(LFS_NOTE);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------
// log, file history, search

const LOG_FORMAT_LIST = LOG_FORMAT;

interface LogQuery {
  ref?: string;
  since?: string;
  until?: string;
  author?: string;
  grep?: string;
  pickaxe?: string;
  path?: string;
  follow?: boolean;
  all?: boolean;
  limit: number;
  skip: number;
}

async function queryLog(
  repo: GitRepo,
  q: LogQuery,
): Promise<{ entries: LogEntry[]; more: boolean }> {
  if (!(await hasHead(repo)) && !q.all) return { entries: [], more: false };
  const a = [
    "log",
    `--format=${LOG_FORMAT_LIST}`,
    `--max-count=${q.limit + 1}`,
    `--skip=${q.skip}`,
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
  ];
  if (q.since) a.push(`--since=${q.since}`);
  if (q.until) a.push(`--until=${q.until}`);
  if (q.author)
    a.push(`--author=${q.author}`, "--regexp-ignore-case", "--fixed-strings");
  if (q.grep)
    a.push(`--grep=${q.grep}`, "--regexp-ignore-case", "--fixed-strings");
  if (q.pickaxe) a.push(`-S${q.pickaxe}`);
  if (q.follow) a.push("--follow");
  if (q.all) a.push("--all");
  if (q.ref) a.push(q.ref);
  if (q.path) a.push("--", q.path);
  const { stdout } = await runGit(a, { cwd: repo.root, maxBytes: 600_000 });
  const all = parseLog(stdout);
  return { entries: all.slice(0, q.limit), more: all.length > q.limit };
}

/** What a list leaves out, so that it is not taken for the whole history. */
function filtersOf(q: LogQuery): string {
  const f = [
    q.author && `author contains "${clean(q.author, 60)}"`,
    q.since && `since ${clean(q.since, 40)}`,
    q.until && `until ${clean(q.until, 40)}`,
    q.grep && `message contains "${clean(q.grep, 80)}"`,
  ].filter(Boolean);
  return f.length ? ` · only: ${f.join(", ")}` : "";
}

function renderCommits(
  repo: GitRepo,
  entries: LogEntry[],
  q: { skip: number; limit: number },
  more: boolean,
): string {
  const shallow = isShallow(repo.root)
    ? " (shallow clone: older commits are not in this repository)"
    : "";
  if (!entries.length)
    return `${q.skip > 0 ? "No more commits." : "No commits match."}${shallow}`;
  const lines = entries.map(
    (e) =>
      `${short(e.hash)} ${e.date} ${clean(e.author, 40)} | ${clean(e.subject, 160)}${e.parents.length > 1 ? " (merge)" : ""}`,
  );
  lines.push(
    more
      ? `showing ${q.skip + 1}-${q.skip + entries.length}; more available: call again with skip=${q.skip + entries.length}`
      : `showing ${q.skip + 1}-${q.skip + entries.length}; end of results${shallow}`,
  );
  return lines.join("\n");
}

function logCommon(args: Args) {
  const q: LogQuery = {
    limit: clampInt(args.limit, 20, 1, LIMITS.maxCommits),
    skip: clampInt(args.skip, 0, 0, 100_000),
  };
  if (args.since !== undefined && args.since !== "")
    q.since = assertSafeDate(args.since, "since");
  if (args.until !== undefined && args.until !== "")
    q.until = assertSafeDate(args.until, "until");
  if (args.author !== undefined && args.author !== "")
    q.author = safeText(args.author, "author", 100);
  if (args.ref !== undefined && args.ref !== "")
    q.ref = assertSafeRev(args.ref, "ref");
  return q;
}

export async function gitLog(ide: WorkspaceIde, args: Args): Promise<string> {
  const { repo, dirs } = await open(ide, args);
  const q = logCommon(args);
  if (args.grep) q.grep = safeText(args.grep, "grep", 200);
  q.all = optBool(args.all_branches, false);
  q.path = pathFilter(repo, dirs, args.path);
  if (q.path && isSecretPath(q.path))
    throw new GitUserError("history of secret-like files is not shown");
  const { entries, more } = await queryLog(repo, q);
  const which = q.all
    ? "all branches"
    : q.ref
      ? clean(q.ref, 100)
      : await currentBranch(repo);
  return `${header(repo)}\ncommits of ${which}${q.path ? ` touching ${clean(q.path, 200)}` : ""}, newest first${filtersOf(q)}\n${notHeadNote(repo, entries, q)}${renderCommits(repo, entries, q, more)}`;
}

export async function gitFileHistory(
  ide: WorkspaceIde,
  args: Args,
): Promise<string> {
  const { repo, dirs } = await open(ide, args);
  const q = logCommon(args);
  q.path = repoRelativePath(repo, dirs, args.path);
  if (isSecretPath(q.path))
    throw new GitUserError("history of secret-like files is not shown");
  q.follow = true;
  const { entries, more } = await queryLog(repo, q);
  return `${header(repo)}\nhistory of ${q.path} (follows renames)${filtersOf(q)}\n${renderCommits(repo, entries, q, more)}`;
}

export async function gitSearchCommits(
  ide: WorkspaceIde,
  args: Args,
): Promise<string> {
  const { repo, dirs } = await open(ide, args);
  const q = logCommon(args);
  const query = safeText(args.query, "query", 200);
  const mode = args.mode === "code" ? "code" : "message";
  if (mode === "code") q.pickaxe = query;
  else q.grep = query;
  q.all = optBool(args.all_branches, false);
  q.path = pathFilter(repo, dirs, args.path);
  if (q.path && isSecretPath(q.path))
    throw new GitUserError("history of secret-like files is not shown");
  const { entries, more } = await queryLog(repo, q);
  const what =
    mode === "code"
      ? "commits that added or removed the text"
      : "commits whose message contains";
  return `${header(repo)}\n${what} "${clean(query, 80)}"${q.all ? " (all branches)" : ""}${filtersOf({ ...q, grep: undefined })}\n${renderCommits(repo, entries, q, more)}`;
}

// ---------------------------------------------------------------------------------------------
// changed files and patches (shared by show, diff, changed_files)

interface ChangeSource {
  /** command head, e.g. ["diff","HEAD"]; options for the output are appended */
  head: string[];
}

const DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-color"];

async function collectChanges(
  repo: GitRepo,
  src: ChangeSource,
  tail: string[],
): Promise<{ changes: FileChange[]; cut: boolean }> {
  const [ns, num] = await Promise.all([
    runGit([...src.head, ...DIFF_FLAGS, "--name-status", "-z", "-M", ...tail], {
      cwd: repo.root,
      maxBytes: 2_000_000,
    }),
    runGit([...src.head, ...DIFF_FLAGS, "--numstat", "-z", "-M", ...tail], {
      cwd: repo.root,
      maxBytes: 2_000_000,
    }),
  ]);
  return {
    changes: mergeChanges(
      parseNameStatusZ(ns.stdout),
      parseNumstatZ(num.stdout),
    ),
    cut: ns.truncated || num.truncated,
  };
}

function renderChangeList(
  changes: FileChange[],
  cap = LIMITS.listFiles,
): string[] {
  const lines: string[] = [];
  let add = 0;
  let del = 0;
  for (const c of changes) {
    add += c.added ?? 0;
    del += c.deleted ?? 0;
  }
  lines.push(`${changes.length} file(s) changed, +${add} -${del}`);
  for (const c of changes.slice(0, cap)) {
    const name = c.from
      ? `${clean(c.from, 200)} -> ${clean(c.path, 200)}`
      : clean(c.path, 200);
    const stat = c.binary
      ? "binary"
      : c.added !== undefined
        ? `+${c.added} -${c.deleted}`
        : "";
    const flags: string[] = [];
    if (isSecretPath(c.path)) flags.push("secret-like file: content withheld");
    else if (isNoisyPath(c.path)) flags.push("lock/generated: patch omitted");
    lines.push(
      `  ${c.status} ${stat ? `${stat} ` : ""}${name}${flags.length ? ` [${flags.join("; ")}]` : ""}`,
    );
  }
  if (changes.length > cap)
    lines.push(`  … ${changes.length - cap} more file(s); narrow with path=`);
  return lines;
}

async function renderPatches(
  repo: GitRepo,
  src: ChangeSource,
  changes: FileChange[],
  explicitPath: boolean,
): Promise<string[]> {
  const out: string[] = [];
  let budget = LIMITS.patchChars;
  let shown = 0;
  let omitted = 0;
  for (const c of changes) {
    if (isSecretPath(c.path) || c.binary) continue;
    if (!explicitPath && isNoisyPath(c.path)) continue;
    if (shown >= LIMITS.patchFiles || budget <= 0) {
      omitted++;
      continue;
    }
    const paths = c.from ? [c.from, c.path] : [c.path];
    let text: string;
    let cut = false;
    try {
      const r = await runGit(
        [...src.head, ...DIFF_FLAGS, "-U3", "-M", "--", ...paths],
        {
          cwd: repo.root,
          maxBytes: 80_000,
        },
      );
      text = r.stdout;
      cut = r.truncated;
    } catch (e) {
      out.push(
        `(patch for ${clean(c.path, 200)} unavailable: ${(e as Error).message})`,
      );
      continue;
    }
    // drop the header lines up to the first hunk; the file list already says what changed
    const lines = text.split("\n");
    const firstHunk = lines.findIndex((l) => l.startsWith("@@"));
    const body = redactKeyLines(
      firstHunk >= 0 ? lines.slice(firstHunk) : lines,
    );
    let kept = body.slice(0, LIMITS.patchLinesPerFile);
    const lineCut = body.length > kept.length || cut;
    let chunk = `--- ${clean(c.path, 200)}\n${kept.map((l) => clean(l, 300)).join("\n")}`;
    if (chunk.length > budget) {
      chunk = chunk.slice(0, budget);
      kept = [];
    }
    budget -= chunk.length;
    shown++;
    out.push(
      lineCut || kept.length === 0
        ? `${chunk}\n… (patch for this file cut; read the file or narrow with path=)`
        : chunk,
    );
  }
  if (omitted)
    out.push(
      `… patch omitted for ${omitted} more file(s) (limit reached); narrow with path=`,
    );
  return out;
}

// ---------------------------------------------------------------------------------------------
// show

export async function gitShow(ide: WorkspaceIde, args: Args): Promise<string> {
  const { repo, dirs } = await open(ide, args);
  const hash = await resolveCommit(repo, args.rev ?? "HEAD", "rev");
  const only = pathFilter(repo, dirs, args.path);

  const meta = await runGit(
    ["show", "-s", "--no-color", `--format=${LOG_FORMAT}`, hash],
    {
      cwd: repo.root,
      maxBytes: 200_000,
    },
  );
  const e = parseLog(meta.stdout)[0];
  if (!e) throw new GitUserError("commit not found");

  const src: ChangeSource = {
    head: ["show", "-m", "--first-parent", "--format=", hash],
  };
  const { changes, cut } = await collectChanges(
    repo,
    src,
    only ? ["--", only] : [],
  );

  // a small change is shown at once; asking for it again would cost more than it takes
  const size = changes.reduce(
    (n, c) => n + (c.added ?? 0) + (c.deleted ?? 0),
    0,
  );
  const wantPatch = optBool(
    args.patch,
    size > 0 && size <= LIMITS.smallPatchLines,
  );

  const lines = [header(repo)];
  lines.push(`commit ${e.hash}`);
  lines.push(
    `author: ${clean(e.author, 60)} · date: ${e.date} · parents: ${e.parents.map(short).join(", ") || "none (root)"}`,
  );
  lines.push(`subject: ${clean(e.subject, 200)}`);
  if (e.body)
    lines.push(`body (untrusted text):\n${clean(e.body, LIMITS.bodyChars)}`);
  lines.push(...renderChangeList(changes));
  if (cut) lines.push("(file list cut: very large commit)");
  if (e.parents.length > 1)
    lines.push("(merge commit: changes shown against the first parent)");
  if (wantPatch) {
    const patches = await renderPatches(repo, src, changes, !!only);
    lines.push(
      ...(patches.length
        ? patches
        : ["(no patch to show: binary, withheld or noisy files only)"]),
    );
  } else if (changes.length) {
    lines.push(
      "patch not included; call again with patch=true (and path= for one file)",
    );
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------
// diff and changed files

async function diffHead(
  repo: GitRepo,
  args: Args,
): Promise<{ src: ChangeSource; label: string }> {
  const from = args.from ? assertSafeRev(args.from, "from") : undefined;
  const to = args.to ? assertSafeRev(args.to, "to") : undefined;
  const staged = optBool(args.staged, false);
  const mergeBase = optBool(args.merge_base, false);
  if (to && !from) throw new GitUserError("`to` needs `from`");
  if (optBool(args.unstaged, false)) {
    if (from || staged)
      throw new GitUserError("`unstaged` cannot be combined with from/staged");
    return {
      src: { head: ["diff"] },
      label:
        "unstaged changes (working tree vs index; untracked files are in git_status)",
    };
  }
  if (from && to) {
    return mergeBase
      ? {
          src: { head: ["diff", `${from}...${to}`] },
          label: `${from}...${to} (changes on ${to} since the common ancestor)`,
        }
      : { src: { head: ["diff", from, to] }, label: `${from} -> ${to}` };
  }
  if (from) {
    return staged
      ? {
          src: { head: ["diff", "--cached", from] },
          label: `${from} -> index (staged)`,
        }
      : { src: { head: ["diff", from] }, label: `${from} -> working tree` };
  }
  if (staged)
    return {
      src: { head: ["diff", "--cached"] },
      label: "staged changes (index vs HEAD)",
    };
  if (!(await hasHead(repo)))
    return {
      src: { head: ["diff", "--cached"] },
      label: "staged changes (no commits yet)",
    };
  return {
    src: { head: ["diff", "HEAD"] },
    label:
      "working tree vs HEAD (tracked files; untracked files are in git_status)",
  };
}

export async function gitDiff(ide: WorkspaceIde, args: Args): Promise<string> {
  const { repo, dirs } = await open(ide, args);
  const { src, label } = await diffHead(repo, args);
  const only = pathFilter(repo, dirs, args.path);
  const wantPatch = optBool(args.patch, true);
  const { changes, cut } = await collectChanges(
    repo,
    src,
    only ? ["--", only] : [],
  );
  if (!changes.length) return `${header(repo)}\ndiff ${label}\nno differences`;
  const lines = [header(repo), `diff ${label}`, ...renderChangeList(changes)];
  if (cut) lines.push("(file list cut: very large diff)");
  if (await lfsFiltersSkipped(repo.root)) lines.push(LFS_NOTE);
  if (wantPatch)
    lines.push(...(await renderPatches(repo, src, changes, !!only)));
  else
    lines.push(
      "patch not included; call again with patch=true (and path= for one file)",
    );
  return lines.join("\n");
}

export async function gitChangedFiles(
  ide: WorkspaceIde,
  args: Args,
): Promise<string> {
  const { repo, dirs } = await open(ide, args);
  if (args.from === undefined || args.from === "") {
    if (args.to) throw new GitUserError("`to` needs `from`");
    // staged, unstaged and untracked, as status groups them
    return statusReport(repo, true, pathFilter(repo, dirs, args.path));
  }
  const from = assertSafeRev(args.from, "from");
  const to = args.to ? assertSafeRev(args.to, "to") : "HEAD";
  const mergeBase = optBool(args.merge_base, false);
  const only = pathFilter(repo, dirs, args.path);
  const src: ChangeSource = {
    head: ["diff", mergeBase ? `${from}...${to}` : `${from}..${to}`],
  };
  // `diff A..B` is accepted by git and means the same as `diff A B`
  const { changes, cut } = await collectChanges(
    repo,
    src,
    only ? ["--", only] : [],
  );
  const cap = clampInt(args.limit, LIMITS.listFiles, 1, 300);
  const lines = [
    header(repo),
    `changed files ${from}${mergeBase ? "..." : ".."}${to}`,
    ...renderChangeList(changes, cap),
  ];
  if (cut) lines.push("(file list cut: very large range)");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------
// branches

async function statusHead(repo: GitRepo) {
  const { stdout } = await runGit(
    ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=no"],
    { cwd: repo.root, maxBytes: 1_000_000 },
  );
  return parseStatusV2(stdout);
}

/** The checked-out branch in words, for results that depend on it. */
async function currentBranch(repo: GitRepo): Promise<string> {
  try {
    const { stdout } = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: repo.root,
      timeoutMs: 5000,
    });
    const name = stdout.trim();
    return name === "HEAD" ? "detached HEAD" : `branch ${clean(name, 150)}`;
  } catch {
    return "the current branch"; // no commits yet
  }
}

export async function gitBranches(
  ide: WorkspaceIde,
  args: Args,
): Promise<string> {
  const { repo } = await open(ide, { repo: args.repo });
  const limit = clampInt(args.limit, 30, 1, LIMITS.maxCommits);
  const st = await statusHead(repo);
  const current =
    st.head === "(detached)"
      ? `(detached HEAD at ${short(st.oid ?? "")})`
      : clean(st.head ?? "?", 150) +
        (st.oid === "(initial)" ? " (no commits yet)" : "");
  const lines = [header(repo), `current branch: ${current}`];

  const list = async (title: string, ref: string) => {
    const { stdout } = await runGit(
      [
        "for-each-ref",
        `--count=${limit + 1}`,
        "--sort=-committerdate",
        "--format=%(HEAD)%00%(refname:short)%00%(objectname)%00%(committerdate:short)%00%(upstream:short)%00%(upstream:track)%00%(symref)%00%(contents:subject)",
        ref,
      ],
      { cwd: repo.root, maxBytes: 200_000 },
    );
    const rows = stdout
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split("\0"))
      .filter((f) => !f[6]); // origin/HEAD only points at another branch
    lines.push(
      `${title} (${rows.length > limit ? `newest ${limit}, more exist` : rows.length}):`,
    );
    for (const [head, name, hash, date, up, track, , subject] of rows.slice(
      0,
      limit,
    )) {
      const tracking = up
        ? ` [${clean(up, 120)}${track ? ` ${clean(track, 60)}` : ""}]`
        : "";
      lines.push(
        `${head === "*" ? "* " : "  "}${clean(name, 150)} ${short(hash)} ${date}${tracking} | ${clean(subject ?? "", 100)}`,
      );
    }
  };
  await list("local branches", "refs/heads");
  await list(
    "remote branches, as of the last fetch (nothing was contacted)",
    "refs/remotes",
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------
// blame

export async function gitBlame(ide: WorkspaceIde, args: Args): Promise<string> {
  const { repo, dirs } = await open(ide, args);
  const rel = repoRelativePath(repo, dirs, args.path);
  if (isSecretPath(rel))
    throw new GitUserError("blame of secret-like files is not shown");
  const start = clampInt(args.start_line, 1, 1, 10_000_000);
  const end = clampInt(
    args.end_line,
    start + 39,
    start,
    start + LIMITS.blameLines - 1,
  );
  const a = ["blame", "--line-porcelain", "-w", "-M", `-L${start},${end}`];
  if (args.rev) a.push(assertSafeRev(args.rev, "rev"));
  a.push("--", rel);
  const { stdout, truncated } = await runGit(a, {
    cwd: repo.root,
    maxBytes: 600_000,
  });
  const lines = parseBlamePorcelain(stdout);
  if (!lines.length)
    return `${header(repo)}\nblame ${rel}: no lines in that range`;
  const out = [
    header(repo),
    `blame ${rel} lines ${start}-${lines[lines.length - 1].line}${args.rev ? ` at ${String(args.rev)}` : ""}`,
  ];
  const texts = redactKeyLines(lines.map((l) => l.text));
  for (const [i, l] of lines.entries()) {
    out.push(
      `${String(l.line).padStart(5)} ${l.uncommitted ? "uncommitted" : short(l.hash).slice(0, 8)} ${l.date || "          "} ${clean(l.author, 24).padEnd(12)} | ${clean(texts[i], 160)}`,
    );
  }
  if (truncated) out.push("(blame output cut)");
  return out.join("\n");
}

// ---------------------------------------------------------------------------------------------
// for the context providers

/** Recent commits, for the @commits menu. */
export async function recentCommits(
  ide: WorkspaceIde,
  limit = 30,
): Promise<LogEntry[]> {
  const { repo } = await open(ide, {});
  const { entries } = await queryLog(repo, { limit, skip: 0 });
  return entries;
}

export async function branchVsBaseRef(
  ide: WorkspaceIde,
): Promise<string | undefined> {
  const { repo } = await open(ide, {});
  for (const b of ["main", "master", "develop"]) {
    try {
      await runGit(["rev-parse", "--verify", "--quiet", `${b}^{commit}`], {
        cwd: repo.root,
        timeoutMs: 5000,
      });
      return b;
    } catch {
      /* try the next one */
    }
  }
  return undefined;
}
