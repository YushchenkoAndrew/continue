import { ToolImpl } from ".";
import { ContextItem } from "../..";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { formatGrepSearchResults } from "../../util/grepSearch";
import { hitsOf, parseSearch } from "../../util/searchResults";
import {
  escapeLiteralForRegex,
  prepareQueryForRipgrep,
} from "../../util/regexValidator";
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

/** How ripgrep, or an editor that only passes its exit code on, says that a pattern is wrong. */
const NOT_A_PATTERN =
  /regex parse error|is not allowed in a regex|PCRE2: error|unrecognized escape|compiled regex|Process exited with code 2/i;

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
  const { files, matches, head } = parseSearch(text, match);
  const unread = /\[\d+ files? or folders could not be read\]/.exec(
    head.join("\n"),
  )?.[0];
  if (files.length === 0)
    return [
      {
        name: "Search results",
        description: "Results from grep search",
        content: ["The search returned no results.", warning, unread]
          .filter(Boolean)
          .join(" "),
      },
    ];
  // the limit counts places in all files, and lines in each of them
  cut ||=
    files.reduce((n, f) => n + f.blocks.length, 0) >= KEPT_RESULTS ||
    files.some((f) => hitsOf(f).length >= KEPT_RESULTS);
  return [
    {
      name: "Search results",
      description: "Results from grep search",
      content: [
        `"${asked}" in the workspace (case ignored; hidden, ignored and generated files left out): ${cut ? "more than " : ""}${matches} match${matches === 1 ? "" : "es"} in ${files.length} file${files.length === 1 ? "" : "s"}.${warning ? ` ${warning}` : ""}${unread ? ` ${unread}` : ""}`,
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

  const prepared = prepareQueryForRipgrep(rawQuery);
  let { query } = prepared;
  // what was changed about the pattern is said, not what one could think about it
  let warning = prepared.warning
    ?.split("; ")
    .filter((w) => w.startsWith("Fixed:"))
    .join("; ");

  const bounded = budgetOf(extras).on("results");
  const search = (q: string) =>
    extras.ide.getSearchResults(
      q,
      bounded ? KEPT_RESULTS : DEFAULT_GREP_SEARCH_RESULTS_LIMIT,
      bounded,
    );
  let results: string;
  try {
    results = await search(query);
  } catch (error) {
    const problem = error instanceof Error ? error.message : String(error);
    // a search that failed is not one without results
    const failed = (e: unknown) =>
      new ContinueError(
        ContinueErrorReason.SearchExecutionFailed,
        `The search for "${rawQuery}" failed, so it is not known whether there are matches: ${e instanceof Error ? e.message : String(e)}`,
      );
    if (!NOT_A_PATTERN.test(problem)) throw failed(error);
    // "foo(" and the like: the text itself is meant
    query = escapeLiteralForRegex(rawQuery);
    warning = `That is not a valid regular expression (${problem.split("\n").pop()!.trim()}), so it was searched for as plain text.`;
    try {
      results = await search(query);
    } catch (e) {
      throw failed(e);
    }
  }

  // "// (5998)" or "items[0]": right as a pattern, but the text itself was meant
  if (/^No matches found/.test(results) && /[()[\]{}|.*+?^$]/.test(query)) {
    const text = escapeLiteralForRegex(rawQuery);
    const same = await search(text).catch(() => "");
    if (text !== query && same && !/^No matches found/.test(same)) {
      query = text;
      results = same;
      warning =
        "As a regular expression this matches nothing; these are the places with exactly this text.";
    }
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
