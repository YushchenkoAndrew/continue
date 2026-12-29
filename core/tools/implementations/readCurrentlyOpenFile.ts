import { getUriDescription } from "../../util/uri";

import { ToolImpl } from ".";
import { throwIfFileIsSecurityConcern } from "../../indexing/ignore";
import { estimateTokens } from "../../util/tokenEstimate";
import { largeFileOutline } from "./largeFile";
import { budgetOf, formatNumberedLines, splitLines } from "./readBudget";
import { throwIfFileExceedsHalfOfContext } from "./readFileLimit";

export const readCurrentlyOpenFileImpl: ToolImpl = async (_, extras) => {
  const result = await extras.ide.getCurrentFile();

  if (result) {
    throwIfFileIsSecurityConcern(result.path);
    const budget = budgetOf(extras);
    const lines = splitLines(result.contents);
    const tokens = estimateTokens(formatNumberedLines(lines, 1));
    if (budget.on("results") && tokens > budget.wholeFile) {
      const { relativePathOrBasename: displayPath } = getUriDescription(
        result.path,
        await extras.ide.getWorkspaceDirs(),
      );
      const outline = await largeFileOutline(
        extras,
        { uri: result.path, displayPath, content: result.contents, lines },
        tokens,
        budget,
      );
      if (outline) return [outline];
    }
    await throwIfFileExceedsHalfOfContext(
      result.path,
      result.contents,
      extras.config.selectedModelByRole.chat,
    );

    const { relativePathOrBasename, last2Parts, baseName } = getUriDescription(
      result.path,
      await extras.ide.getWorkspaceDirs(),
    );

    return [
      {
        name: `Current file: ${baseName}`,
        description: last2Parts,
        content: `\`\`\`${relativePathOrBasename}\n${result.contents}\n\`\`\``,
        uri: {
          type: "file",
          value: result.path,
        },
      },
    ];
  } else {
    return [
      {
        name: `No Current File`,
        description: "",
        content: "There are no files currently open.",
      },
    ];
  }
};
