import { ToolImpl } from ".";
import { ContextItem } from "../..";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { formatGrepSearchResults } from "../../util/grepSearch";
import { parseSearch } from "../../util/searchResults";
import { prepareQueryForRipgrep } from "../../util/regexValidator";
import { getStringArg } from "../parseArgs";
import { budgetOf } from "./readBudget";

const DEFAULT_GREP_SEARCH_RESULTS_LIMIT = 100;
const DEFAULT_GREP_SEARCH_CHAR_LIMIT = 7500; // ~1500 tokens, will keep truncation simply for now
/**
 * What is kept of a search. How much of it the model gets is decided where every result enters the
 * conversation (core/util/resultView.ts); there it can also be paged through.
 */
const KEPT_RESULTS = 3000;
const KEPT_CHARS = 400_000;

function splitGrepResultsByFile(content: string): ContextItem[] {
  const matches = [...content.matchAll(/^\.\/([^\n]+)$/gm)];

  const contextItems: ContextItem[] = [];

  for (let i = 0; i < matches.length; i++) {
    const match = matches[i];
    const filepath = match[1];
    const startIndex = match.index!;
    const endIndex =
      i < matches.length - 1 ? matches[i + 1].index! : content.length;

    // Extract grepped content for this file
    const fileContent = content
      .substring(startIndex, endIndex)
      .replace(/^\.\/[^\n]+\n/, "") // remove the line with file path
      .trim();

    if (fileContent) {
      contextItems.push({
        name: `Search results in ${filepath}`,
        description: `Grep search results from ${filepath}`,
        content: fileContent,
        uri: { type: "file", value: filepath },
      });
    }
  }

  return contextItems;
}

/** All that was found, with how much that is; one item, so that later searches can be answered by it. */
function counted(
  asked: string,
  pattern: string,
  results: string,
  warning?: string,
): ContextItem[] {
  let cut = results.length > KEPT_CHARS;
  const text = cut
    ? results.slice(0, results.lastIndexOf("\n", KEPT_CHARS))
    : results;
  let match: RegExp | undefined;
  try {
    match = new RegExp(pattern, "i");
  } catch {
    // ripgrep knows patterns that JavaScript does not; its marks tell the matches anyway
  }
  const { files, matches } = parseSearch(text, match);
  if (files.length === 0)
    return [
      {
        name: "Search results",
        description: "Results from grep search",
        content: "The search returned no results.",
      },
    ];
  cut ||= files.reduce((n, f) => n + f.blocks.length, 0) >= KEPT_RESULTS;
  return [
    {
      name: "Search results",
      description: "Results from grep search",
      content: [
        `"${asked}" in the workspace (case ignored; ignored and generated folders left out): ${cut ? "more than " : ""}${matches} match${matches === 1 ? "" : "es"} in ${files.length} file${files.length === 1 ? "" : "s"}.${warning ? ` ${warning}` : ""}`,
        ...files.flatMap((f) => [
          `./${f.path}`,
          ...f.blocks.flatMap((b, i) => [
            ...(i > 0 ? ["--"] : []),
            ...b.map((l) =>
              l.n === undefined
                ? l.text
                : `${l.n}${l.hit ? ":" : "-"}${l.text}`,
            ),
          ]),
        ]),
      ].join("\n"),
    },
    ...(cut
      ? [
          {
            name: "Truncation warning",
            description: "",
            content:
              "There are more matches than are kept. Use a narrower pattern.",
          },
        ]
      : []),
  ];
}

export const grepSearchImpl: ToolImpl = async (args, extras) => {
  const rawQuery = getStringArg(args, "query");

  const { query, warning } = prepareQueryForRipgrep(rawQuery);

  const bounded = budgetOf(extras).on("results");
  let results: string;
  try {
    results = await extras.ide.getSearchResults(
      query,
      bounded ? KEPT_RESULTS : DEFAULT_GREP_SEARCH_RESULTS_LIMIT,
      bounded,
    );
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    // Helpful error for common ripgrep exit code
    if (errorMessage.includes("Process exited with code 2")) {
      return [
        {
          name: "Search error",
          description: "The search query could not be processed",
          content: `The search failed due to an invalid regex pattern.\n\nOriginal query: ${rawQuery}\nProcessed query: ${query}\n\nError: ${errorMessage}\n\nTip: If you're searching for literal text with special characters, the query was automatically escaped. If you need regex patterns, ensure they use proper regex syntax.`,
        },
      ];
    }

    throw new ContinueError(
      ContinueErrorReason.SearchExecutionFailed,
      errorMessage,
    );
  }

  if (bounded) return counted(rawQuery, query, results, warning);

  const { formatted, numResults, truncated } = formatGrepSearchResults(
    results,
    DEFAULT_GREP_SEARCH_CHAR_LIMIT,
  );

  if (numResults === 0) {
    return [
      {
        name: "Search results",
        description: "Results from grep search",
        content: "The search returned no results.",
      },
    ];
  }

  const truncationReasons: string[] = [];
  if (numResults === DEFAULT_GREP_SEARCH_RESULTS_LIMIT) {
    truncationReasons.push(
      `the number of results exceeded ${DEFAULT_GREP_SEARCH_RESULTS_LIMIT}`,
    );
  }
  if (truncated) {
    truncationReasons.push(
      `the number of characters exceeded ${DEFAULT_GREP_SEARCH_CHAR_LIMIT}`,
    );
  }

  let contextItems: ContextItem[];

  const splitByFile: boolean = args?.splitByFile || false;
  if (splitByFile) {
    contextItems = splitGrepResultsByFile(formatted);
  } else {
    contextItems = [
      {
        name: "Search results",
        description: "Results from grep search",
        content: formatted,
      },
    ];
  }

  // Add warnings about query modifications or truncation
  const warnings: string[] = [];
  if (warning) {
    warnings.push(warning);
  }
  if (truncationReasons.length > 0) {
    warnings.push(
      `Results were truncated because ${truncationReasons.join(" and ")}`,
    );
  }

  if (truncationReasons.length > 0) {
    contextItems.push({
      name: "Truncation warning",
      description: "",
      content: `The above search results were truncated because ${truncationReasons.join(" and ")}. If the results are not satisfactory, try refining your search query.`,
    });
  }
  return contextItems;
};
