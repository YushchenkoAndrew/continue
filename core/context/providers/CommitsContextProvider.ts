import {
  ContextItem,
  ContextProviderDescription,
  ContextProviderExtras,
  ContextSubmenuItem,
  LoadSubmenuItemsArgs,
} from "../../index.js";
import { GitUserError, short } from "../../git/gitCore";
import {
  branchVsBaseRef,
  gitDiff,
  gitShow,
  recentCommits,
} from "../../git/gitOps";
import { BaseContextProvider } from "../index.js";

const WORKING = "@working-tree";
const STAGED = "@staged";
const BRANCH = "@branch-vs-base";

/**
 * `@commits`: pick a recent commit (message, files, bounded patch) or one of the diffs:
 * uncommitted changes, staged changes, or this branch against main/master. Items are listed when
 * the menu opens (30 commits at most); nothing is loaded into a conversation until one is chosen.
 */
class CommitsContextProvider extends BaseContextProvider {
  static description: ContextProviderDescription = {
    title: "commits",
    displayTitle: "Commits and diffs",
    description: "Recent commits and diffs",
    type: "submenu",
  };

  async getContextItems(
    query: string,
    extras: ContextProviderExtras,
  ): Promise<ContextItem[]> {
    const name = query.slice(0, 80);
    try {
      let content: string;
      if (query === WORKING) content = await gitDiff(extras.ide, {});
      else if (query === STAGED)
        content = await gitDiff(extras.ide, { staged: true });
      else if (query === BRANCH) {
        const base = await branchVsBaseRef(extras.ide);
        if (!base)
          throw new GitUserError(
            "No main, master or develop branch to compare with.",
          );
        content = await gitDiff(extras.ide, {
          from: base,
          to: "HEAD",
          merge_base: true,
        });
      } else {
        content = await gitShow(extras.ide, { rev: query, patch: true });
      }
      return [{ name, description: "Git (read-only)", content }];
    } catch (e) {
      if (e instanceof GitUserError) {
        return [{ name, description: "Git unavailable", content: e.message }];
      }
      throw e;
    }
  }

  async loadSubmenuItems(
    args: LoadSubmenuItemsArgs,
  ): Promise<ContextSubmenuItem[]> {
    const items: ContextSubmenuItem[] = [
      {
        id: WORKING,
        title: "Uncommitted changes",
        description: "working tree vs HEAD",
      },
      { id: STAGED, title: "Staged changes", description: "index vs HEAD" },
      {
        id: BRANCH,
        title: "This branch vs main/master",
        description: "since it diverged",
      },
    ];
    try {
      for (const c of await recentCommits(args.ide, 30)) {
        items.push({
          id: c.hash,
          title: `${short(c.hash)} ${c.subject.slice(0, 80)}`,
          description: `${c.date} ${c.author}`,
        });
      }
    } catch {
      // no repository: the diff entries stay and explain themselves when chosen
    }
    return items;
  }
}

export default CommitsContextProvider;
