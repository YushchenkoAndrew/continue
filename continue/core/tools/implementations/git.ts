import { ToolImpl } from ".";
import { ContextItem } from "../..";
import { GitUserError } from "../../git/gitCore";
import {
  gitBlame,
  gitBranches,
  gitChangedFiles,
  gitDiff,
  gitFileHistory,
  gitLog,
  gitSearchCommits,
  gitShow,
  gitStatus,
} from "../../git/gitOps";

type Op = (ide: any, args: Record<string, unknown>) => Promise<string>;

function wrap(name: string, op: Op): ToolImpl {
  return async (args, extras): Promise<ContextItem[]> => {
    try {
      const content = await op(
        extras.ide,
        (args ?? {}) as Record<string, unknown>,
      );
      return [{ name, description: "read-only Git data", content }];
    } catch (e) {
      // expected problems (no repository, bad revision, ...) are plain tool errors, no stack
      if (e instanceof GitUserError) throw new Error(e.message);
      throw e;
    }
  };
}

export const gitStatusImpl = wrap("Git status", gitStatus);
export const gitBranchesImpl = wrap("Git branches", gitBranches);
export const gitLogImpl = wrap("Git log", gitLog);
export const gitShowImpl = wrap("Git show", gitShow);
export const gitDiffImpl = wrap("Git diff", gitDiff);
export const gitFileHistoryImpl = wrap("Git file history", gitFileHistory);
export const gitBlameImpl = wrap("Git blame", gitBlame);
export const gitChangedFilesImpl = wrap("Git changed files", gitChangedFiles);
export const gitSearchCommitsImpl = wrap(
  "Git search commits",
  gitSearchCommits,
);
