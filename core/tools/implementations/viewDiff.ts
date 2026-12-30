import { ToolImpl } from ".";
import { listRepos } from "../../git/gitCore";
import { gitDiffImpl } from "./git";

const MAX_REPOS = 5;

/**
 * What was changed since the last commit, now: not the diff the autocomplete keeps for a minute,
 * and not "empty" when Git could not be asked. With several repositories, that of each.
 */
export const viewDiffImpl: ToolImpl = async (_args, extras) => {
  const { repos } = await listRepos(extras.ide);
  if (repos.length < 2) return gitDiffImpl({}, extras);
  const shown = repos.slice(0, MAX_REPOS);
  const items = (
    await Promise.all(shown.map((r) => gitDiffImpl({ repo: r.root }, extras)))
  ).flat();
  if (repos.length > shown.length)
    items.push({
      name: "Not shown",
      description: "",
      content: `${repos.length - shown.length} more repositories are not shown; use git_diff with repo=<name>.`,
    });
  return items;
};
