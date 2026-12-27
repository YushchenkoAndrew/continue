import { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

/**
 * Read-only Git tools. Descriptions are kept short on purpose: they are part of every request
 * that includes them (the GUI only includes them when the conversation is about Git, see
 * gui/src/util/toolRelevance.ts).
 */

const REPO = {
  type: "string",
  description: "Repository folder name, if the workspace has several",
};
const LIMIT = {
  type: "number",
  description: "Max results (default 20, max 100)",
};
const SKIP = {
  type: "number",
  description: "Results to skip, for the next page",
};
const PATH = { type: "string", description: "File or folder" };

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
  "Branch, HEAD and staged/modified/untracked files (read-only).",
  { repo: REPO },
);

export const gitLogTool = gitTool(
  BuiltInToolNames.GitLog,
  "Git Log",
  "list commits",
  "List commits, newest first, paginated (read-only).",
  {
    repo: REPO,
    ref: { type: "string", description: "Branch, tag or hash (default HEAD)" },
    since: { type: "string", description: "e.g. 2026-12-01 or '2 weeks ago'" },
    until: { type: "string" },
    author: { type: "string" },
    grep: { type: "string", description: "Text in the commit message" },
    path: PATH,
    limit: LIMIT,
    skip: SKIP,
  },
);

export const gitShowTool = gitTool(
  BuiltInToolNames.GitShow,
  "Git Show",
  "show a commit",
  "One commit: message, changed files, and the patch only with patch=true.",
  {
    repo: REPO,
    rev: {
      type: "string",
      description: "Hash, branch, tag or HEAD~N (default HEAD)",
    },
    patch: { type: "boolean", description: "Include the patch (bounded)" },
    path: { type: "string", description: "Only this file or folder" },
  },
);

export const gitDiffTool = gitTool(
  BuiltInToolNames.GitDiff,
  "Git Diff",
  "diff changes",
  "Diff with file list and bounded patch. No args = working tree vs HEAD.",
  {
    repo: REPO,
    from: { type: "string", description: "Revision to compare from" },
    to: { type: "string", description: "Revision to compare to (needs from)" },
    merge_base: {
      type: "boolean",
      description: "Changes on `to` since it diverged from `from`",
    },
    staged: { type: "boolean", description: "Staged changes only" },
    path: PATH,
    patch: { type: "boolean", description: "Include patches (default true)" },
  },
);

export const gitFileHistoryTool = gitTool(
  BuiltInToolNames.GitFileHistory,
  "Git File History",
  "show file history",
  "Commits that changed one file, following renames.",
  {
    repo: REPO,
    path: PATH,
    limit: LIMIT,
    skip: SKIP,
    since: { type: "string" },
    until: { type: "string" },
  },
  ["path"],
);

export const gitBlameTool = gitTool(
  BuiltInToolNames.GitBlame,
  "Git Blame",
  "blame lines",
  "Who last changed lines of a file (max 200 lines).",
  {
    repo: REPO,
    path: PATH,
    start_line: { type: "number" },
    end_line: { type: "number" },
    rev: { type: "string", description: "Blame as of this revision" },
  },
  ["path", "start_line"],
);

export const gitChangedFilesTool = gitTool(
  BuiltInToolNames.GitChangedFiles,
  "Git Changed Files",
  "list changed files",
  "Files changed between two revisions, with +/- counts.",
  {
    repo: REPO,
    from: { type: "string" },
    to: { type: "string", description: "Default HEAD" },
    merge_base: {
      type: "boolean",
      description: "Since `to` diverged from `from`",
    },
    path: PATH,
  },
  ["from"],
);

export const gitSearchCommitsTool = gitTool(
  BuiltInToolNames.GitSearchCommits,
  "Git Search Commits",
  "search commits",
  "Find commits by message text, or by code text added or removed (mode=code).",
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
    since: { type: "string" },
    until: { type: "string" },
    author: { type: "string" },
    limit: LIMIT,
    skip: SKIP,
  },
  ["query"],
);

export const gitTools: Tool[] = [
  gitStatusTool,
  gitLogTool,
  gitShowTool,
  gitDiffTool,
  gitFileHistoryTool,
  gitBlameTool,
  gitChangedFilesTool,
  gitSearchCommitsTool,
];
