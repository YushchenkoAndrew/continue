import { ToolImpl } from ".";
import { ContextItem, RangeInFile, ToolExtras } from "../..";
import { retrieveContextItemsFromEmbeddings } from "../../context/retrieval/retrieval";
import { fuseHits } from "../projectIndex/fuse";
import { getProjectIndexes, toRelative } from "../projectIndex/projectIndex";
import { rankFiles } from "../projectIndex/rank";
import { mapTokens, taskMap } from "../projectIndex/taskMap";
import { getStringArg } from "../parseArgs";
import { readBudgetChars } from "./readBudget";

/** The same order as in the prepared context, and not everything from one file. */
async function inCommonOrder(
  query: string,
  results: ContextItem[],
  extras: ToolExtras,
): Promise<ContextItem[]> {
  try {
    const indexes = await getProjectIndexes(extras.ide);
    const pathOf = (r: ContextItem) => {
      const uri = r.uri?.type === "file" ? r.uri.value : "";
      for (const i of indexes) {
        const rel = toRelative(i, uri);
        if (rel !== uri) return rel;
      }
      return uri;
    };
    // the first item can be an instruction and no code
    const code = results.filter((r) => r.uri?.type === "file");
    const rest = results.filter((r) => r.uri?.type !== "file");
    const ranking = rankFiles(indexes, query, {
      semantic: code.map((r) => ({ path: pathOf(r) })),
    });
    return [...rest, ...fuseHits(code, pathOf, ranking).hits];
  } catch {
    return results;
  }
}

export const codebaseToolImpl: ToolImpl = async (args, extras) => {
  const query = getStringArg(args, "query");

  const contextExtras = {
    config: extras.config,
    fullInput: query,
    embeddingsProvider: extras.config.selectedModelByRole.embed,
    reranker: extras.config.selectedModelByRole.rerank,
    llm: extras.llm,
    ide: extras.ide,
    selectedCode: [] as RangeInFile[],
    fetch: extras.fetch,
    isInAgentMode: true, // always true in tool call
  };

  // Use the existing retrieval function to get context items
  const results = await retrieveContextItemsFromEmbeddings(
    contextExtras,
    undefined,
    undefined,
  );

  // that nothing was found comes as an instruction, which is no result
  if (results.every((r) => r.hidden)) {
    // without an index of meanings there are still words, names and imports
    const ranking = rankFiles(await getProjectIndexes(extras.ide), query);
    const map = await taskMap(extras.ide, ranking, query, {
      tokens: mapTokens(extras.config.selectedModelByRole.chat?.contextLength),
    });
    if (map.shown.length > 0)
      return [
        {
          name: "Files",
          description: "Codebase search",
          content: `The code index has nothing for this (not built yet, or no embeddings model). Files by words, names and imports instead:\n${map.text}`,
        },
      ];
    return [
      {
        name: "No Results",
        description: "Codebase search",
        content: `No relevant code found for query: "${query}". This could mean:
- The codebase hasn't been indexed yet
- No code matches the search criteria
- Embeddings provider is not configured

Try re-indexing the codebase or using a more specific query.`,
      },
    ];
  }

  const ordered = await inCommonOrder(query, results, extras);

  // Bound the total size so a few large chunks cannot flood a small context.
  let remaining = readBudgetChars(
    extras.config.selectedModelByRole.chat?.contextLength,
  );
  const bounded = [];
  for (const item of ordered) {
    if (remaining <= 400) {
      bounded.push({
        name: "Not shown",
        description: "Codebase search",
        content: `${ordered.length - bounded.length} more results are not shown. Ask a narrower question for them.`,
      });
      break;
    }
    const content =
      item.content.length > remaining
        ? item.content.slice(0, remaining) +
          "\n…[truncated; use read_symbol/read_file for more]"
        : item.content;
    remaining -= content.length;
    bounded.push({ ...item, content });
  }
  return bounded;
};
