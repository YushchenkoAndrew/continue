import {
  ContextItem,
  ContextProviderDescription,
  ContextProviderExtras,
} from "../../index.js";
import { GitUserError } from "../../git/gitCore";
import { gitLog, gitStatus } from "../../git/gitOps";
import { BaseContextProvider } from "../index.js";

/**
 * `@git`: where the repository stands now (branch, changes) and the latest commits.
 * Read-only and bounded; nothing is loaded until the user adds it to a message.
 */
class GitContextProvider extends BaseContextProvider {
  static description: ContextProviderDescription = {
    title: "git",
    displayTitle: "Git",
    description: "Repository status and recent commits",
    type: "normal",
  };

  async getContextItems(
    _query: string,
    extras: ContextProviderExtras,
  ): Promise<ContextItem[]> {
    const depth =
      typeof this.options?.depth === "number" ? this.options.depth : 10;
    try {
      const status = await gitStatus(extras.ide, {});
      const log = await gitLog(extras.ide, {
        limit: Math.min(Math.max(depth, 1), 50),
      });
      return [
        {
          name: "Git",
          description: "Repository status and recent commits",
          content: `${status}\n\nrecent commits:\n${log.split("\n").slice(2).join("\n")}`,
        },
      ];
    } catch (e) {
      if (e instanceof GitUserError) {
        return [
          { name: "Git", description: "Git unavailable", content: e.message },
        ];
      }
      throw e;
    }
  }
}

export default GitContextProvider;
