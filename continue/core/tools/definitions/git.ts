import { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

/**
 * Read-only Git tools. A description is what a model picks a tool by, so each one says what comes
 * back and which questions it answers. They are part of every request (see gitSchemaSize for the
 * budget), so they stay short.
 */

const REPO = {
  type: "string",
  description: "Repository name, only if there are several",
};
const LIMIT = {
  type: "number",
  description: "Max results (default 20, max 100)",
};
const SKIP = {
  type: "number",
  description: "Results to skip, for the next page",
};
const PATH = {
  type: "string",
  description: "Only this file or folder",
};
const FILE = { type: "string", description: "The file" };
const SINCE = {
  type: "string",
  description: "e.g. 2026-12-01 or '2 weeks ago'",
};
const UNTIL = { type: "string" };

function gitTool(
  name: BuiltInToolNames,
  displayTitle: string,
  verb: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[] = [],
): Tool {
  return {
    type: "function",
    displayTitle,
    wouldLikeTo: `${verb} in Git`,
    isCurrently: `reading Git: ${verb}`,
    hasAlready: `read Git: ${verb}`,
    readonly: true,
    isInstant: false,
    group: BUILT_IN_GROUP_NAME,
    function: {
      name,
      description,
      parameters: { type: "object", required, properties },
    },
    defaultToolPolicy: "allowedWithoutPermission",
    toolCallIcon: "CodeBracketIcon",
  };
}

export const gitStatusTool = gitTool(
  BuiltInToolNames.GitStatus,
  "Git Status",
  "check status",
  "Current branch, its upstream (ahead/behind), HEAD commit and the staged, modified and untracked files. Use for 'what branch am I on' and 'my current changes'. Read-only, finds the repository itself.",
  { repo: REPO },
);

export const gitBranchesTool = gitTool(
  BuiltInToolNames.GitBranches,
  "Git Branches",
  "list branches",
  "Current branch plus all local and remote branches with last commit and tracking. Use instead of `git branch`. Read-only.",
  { repo: REPO, limit: LIMIT },
);

export const gitLogTool = gitTool(
  BuiltInToolNames.GitLog,
  "Git Log",
  "list commits",
  "Recent commits, newest first: hash, date, author, subject. Use for 'show the last N commits' (limit=N) and 'what changed recently'. Read-only, no cd needed.",
  {
    repo: REPO,
    limit: LIMIT,
    skip: SKIP,
    ref: { type: "string", description: "Branch, tag or hash (default HEAD)" },
    all_branches: { type: "boolean", description: "Commits of every branch" },
    since: SINCE,
    until: UNTIL,
    author: { type: "string" },
    grep: { type: "string", description: "Text in the commit message" },
    path: PATH,
  },
);

export const gitShowTool = gitTool(
  BuiltInToolNames.GitShow,
  "Git Show",
  "show a commit",
  "Details of one commit: full message and changed files; patch=true adds its diff. Read-only.",
  {
    repo: REPO,
    rev: {
      type: "string",
      description: "Hash, branch, tag or HEAD~N (default HEAD)",
    },
    patch: { type: "boolean", description: "Include the diff (bounded)" },
    path: PATH,
  },
);

export const gitDiffTool = gitTool(
  BuiltInToolNames.GitDiff,
  "Git Diff",
  "diff changes",
  "The diff itself. No arguments: all uncommitted changes. staged=true, unstaged=true, or from/to to compare commits or branches. Read-only.",
  {
    repo: REPO,
    staged: { type: "boolean", description: "Staged changes only" },
    unstaged: { type: "boolean", description: "Not yet staged changes only" },
    from: { type: "string", description: "Revision to compare from" },
    to: { type: "string", description: "Revision to compare to (needs from)" },
    merge_base: {
      type: "boolean",
      description: "Changes on `to` since it diverged from `from`",
    },
    path: PATH,
    patch: { type: "boolean", description: "Include patches (default true)" },
  },
);

export const gitChangedFilesTool = gitTool(
  BuiltInToolNames.GitChangedFiles,
  "Git Changed Files",
  "list changed files",
  "Names of changed files, no patch. No arguments: staged, unstaged and untracked. With from (and to): files changed between revisions, with line counts. Read-only.",
  {
    repo: REPO,
    from: { type: "string", description: "Revision to compare from" },
    to: { type: "string", description: "Default HEAD" },
    merge_base: {
      type: "boolean",
      description: "Since `to` diverged from `from`",
    },
    path: PATH,
  },
);

export const gitFileHistoryTool = gitTool(
  BuiltInToolNames.GitFileHistory,
  "Git File History",
  "show file history",
  "Commits that changed one file, following renames. Use for 'history of this file'. Read-only.",
  {
    repo: REPO,
    path: FILE,
    limit: LIMIT,
    skip: SKIP,
    since: SINCE,
    until: UNTIL,
  },
  ["path"],
);

export const gitBlameTool = gitTool(
  BuiltInToolNames.GitBlame,
  "Git Blame",
  "blame lines",
  "Commit, author and date of each line of a file (max 200 lines). Use for 'who changed this line'. Read-only.",
  {
    repo: REPO,
    path: FILE,
    start_line: { type: "number" },
    end_line: { type: "number" },
    rev: { type: "string", description: "Blame as of this revision" },
  },
  ["path", "start_line"],
);

export const gitSearchCommitsTool = gitTool(
  BuiltInToolNames.GitSearchCommits,
  "Git Search Commits",
  "search commits",
  "Find the commit that did something: by message text, or with mode=code by code added or removed. Read-only.",
  {
    repo: REPO,
    query: { type: "string" },
    mode: {
      type: "string",
      enum: ["message", "code"],
      description: "Default message",
    },
    all_branches: { type: "boolean" },
    path: PATH,
    since: SINCE,
    until: UNTIL,
    author: { type: "string" },
    limit: LIMIT,
    skip: SKIP,
  },
  ["query"],
);

export const gitTools: Tool[] = [
  gitStatusTool,
  gitBranchesTool,
  gitLogTool,
  gitShowTool,
  gitDiffTool,
  gitChangedFilesTool,
  gitFileHistoryTool,
  gitBlameTool,
  gitSearchCommitsTool,
];
