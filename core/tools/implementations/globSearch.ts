import { ToolImpl } from ".";
import { ContextItem, IDE } from "../..";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { findInWorkspace, isAbsolutePath } from "../../util/workspacePath";
import { getStringArg } from "../parseArgs";

const MAX_AGENT_GLOB_RESULTS = 100;

/** Patterns are relative to the workspace folder: "./src/**" and an absolute path fit nothing. */
async function fromWorkspace(pattern: string, ide: IDE): Promise<string> {
  let glob = pattern.trim().replace(/^(?:\.[\\/])+/, "");
  if (isAbsolutePath(glob)) {
    const fixed = /^[^*?[{]*(?=[\\/])/.exec(glob)?.[0] ?? glob;
    const { path, outside } = await findInWorkspace(fixed || "/", ide);
    if (!outside) {
      const rest = glob.slice(fixed.length).replace(/^[\\/]+/, "");
      glob = path === "." ? rest : `${path}/${rest}`;
    }
  }
  return glob;
}

export const fileGlobSearchImpl: ToolImpl = async (args, extras) => {
  const pattern = await fromWorkspace(
    getStringArg(args, "pattern"),
    extras.ide,
  );
  let found: string[];
  try {
    // one more than is shown tells whether there are more
    found = await extras.ide.getFileResults(
      pattern,
      MAX_AGENT_GLOB_RESULTS + 1,
    );
  } catch (e) {
    throw new ContinueError(
      ContinueErrorReason.SearchExecutionFailed,
      `The search for ${pattern} failed, so it is not known whether there are such files: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  // some editors say it in words
  const all = found.filter(
    (f) => f.trim() && !f.startsWith("No matches found"),
  );
  const results = all.slice(0, MAX_AGENT_GLOB_RESULTS);

  if (results.length === 0) {
    return [
      {
        name: "File results",
        description: "glob search",
        content: "The glob search returned no results.",
      },
    ];
  }
  const contextItems: ContextItem[] = [
    {
      name: "File results",
      description: "glob search",
      content: results.join("\n"),
    },
  ];

  // In case of truncation, add a warning
  if (all.length > MAX_AGENT_GLOB_RESULTS) {
    contextItems.push({
      name: "Truncation warning",
      description: "",
      content: `Warning: the results above were truncated to the first ${MAX_AGENT_GLOB_RESULTS} files. If the results are not satisfactory, refine your search pattern`,
    });
  }

  return contextItems;
};
