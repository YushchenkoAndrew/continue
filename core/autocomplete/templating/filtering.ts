import { countTokensTimed as countTokens } from "../util/AutocompleteTimings";
import { SnippetPayload } from "../snippets";
import {
  AutocompleteCodeSnippet,
  AutocompleteSnippet,
  AutocompleteStaticSnippet,
} from "../snippets/types";
import { HelperVars } from "../util/HelperVars";
import { formatOpenedFilesContext } from "./formatOpenedFilesContext";
import {
  SOURCE_SCORE,
  ScoredSnippet,
  SnippetSource,
  TRIMMABLE,
  dropOverlapping,
  fitSnippet,
  rankSnippets,
} from "./relevance";

import { isValidSnippet } from "./validation";

/**
 * The context budget moves in steps. Were it exact, every keystroke would change it by a token
 * or two and with it how much of a context file is kept, which changes the start of the prompt
 * and throws away the server's prompt cache.
 */
const BUDGET_STEP = 64;

const getRemainingTokenCount = (helper: HelperVars): number => {
  const tokenCount = countTokens(helper.prunedCaretWindow, helper.modelName);
  const remaining = helper.options.maxPromptTokens - tokenCount;

  return remaining > BUDGET_STEP
    ? remaining - (remaining % BUDGET_STEP)
    : remaining;
};

/** Sources whose content changes while the user types or moves around. */
const VOLATILE: ReadonlySet<SnippetSource> = new Set<SnippetSource>([
  "recentlyEdited",
  "recentlyVisited",
  "clipboard",
  "diff",
]);

/**
 * Prompt order: least relevant first, and everything that changes between keystrokes after
 * everything that does not. llama.cpp reuses its cache only up to the first difference, so a
 * changing snippet in front makes it reprocess all the context behind it.
 */
function promptOrder(chosen: ScoredSnippet[]): AutocompleteSnippet[] {
  const reversed = chosen.slice().reverse();
  return [
    ...reversed.filter((c) => !VOLATILE.has(c.source)),
    ...reversed.filter((c) => VOLATILE.has(c.source)),
  ].map((c) => c.snippet);
}

const TOKEN_BUFFER = 10; // We may need extra tokens for snippet description etc.

function filterSnippetsAlreadyInCaretWindow(
  snippets: (AutocompleteCodeSnippet | AutocompleteStaticSnippet)[],
  caretWindow: string,
): (AutocompleteCodeSnippet | AutocompleteStaticSnippet)[] {
  return snippets.filter(
    (s) => s.content.trim() !== "" && !caretWindow.includes(s.content.trim()),
  );
}

const MAX_BASE_SNIPPETS = 6;

export const getSnippets = (
  helper: HelperVars,
  payload: SnippetPayload,
): AutocompleteSnippet[] => {
  const caretWindow = helper.prunedCaretWindow;
  const importDefinitions = filterSnippetsAlreadyInCaretWindow(
    payload.importDefinitionSnippets,
    caretWindow,
  );
  const rootPath = filterSnippetsAlreadyInCaretWindow(
    payload.rootPathSnippets,
    caretWindow,
  );
  const statics = filterSnippetsAlreadyInCaretWindow(
    payload.staticSnippet,
    caretWindow,
  );

  // A source is on when its option is true or a number. The number used to be a priority among
  // sources; ranking is now by relevance, so it only switches the source on.
  const scoreOf = (
    source: SnippetSource,
    option: boolean | number | undefined,
  ): number | undefined => (option ? SOURCE_SCORE[source] : undefined);

  const sources: {
    source: SnippetSource;
    score: number | undefined;
    snippets: AutocompleteSnippet[];
  }[] = [
    {
      source: "importDefinition",
      score: SOURCE_SCORE.importDefinition,
      snippets: importDefinitions,
    },
    {
      source: "skeleton",
      score: SOURCE_SCORE.skeleton,
      snippets: payload.fileSkeletonSnippets ?? [],
    },
    { source: "rootPath", score: SOURCE_SCORE.rootPath, snippets: rootPath },
    { source: "static", score: SOURCE_SCORE.static, snippets: statics },
    {
      source: "recentlyEdited",
      score: scoreOf(
        "recentlyEdited",
        helper.options.experimental_includeRecentlyEditedRanges,
      ),
      snippets: payload.recentlyEditedRangeSnippets,
    },
    {
      source: "recentlyVisited",
      score: scoreOf(
        "recentlyVisited",
        helper.options.experimental_includeRecentlyVisitedRanges,
      ),
      snippets: payload.recentlyVisitedRangesSnippets,
    },
    {
      source: "clipboard",
      score: scoreOf("clipboard", helper.options.experimental_includeClipboard),
      snippets: payload.clipboardSnippets,
    },
    {
      source: "diff",
      score: scoreOf("diff", helper.options.experimental_includeDiff),
      snippets: payload.diffSnippets,
    },
  ];

  const candidates: ScoredSnippet[] = [];
  let order = 0;
  for (const { source, score, snippets } of sources) {
    if (score === undefined) continue;
    for (const snippet of snippets) {
      if (!isValidSnippet(snippet)) continue;
      // Definitions carry how near the cursor their symbol is used: nearer ranks higher.
      const bonus =
        source === "importDefinition"
          ? ((snippet as AutocompleteCodeSnippet).relevance ?? 0)
          : 0;
      candidates.push({
        snippet,
        source,
        score: score + bonus,
        order: order++,
      });
    }
  }

  const ranked = dropOverlapping(rankSnippets(candidates));

  // Recently opened files fill whatever is left, with their own adaptive trimming.
  const openedEnabled = helper.options.useRecentlyOpened;

  const chosen: ScoredSnippet[] = [];
  let remainingTokenCount = getRemainingTokenCount(helper);
  let definitionsKept = 0;

  // The skeleton (enclosing scope, imports, siblings of the current file) is already capped at
  // half of the room that is left, so setting its share aside up front means definitions can
  // never push the current file's own context out of the prompt.
  const skeleton = ranked.find((r) => r.source === "skeleton");
  let reserved = skeleton
    ? Math.min(
        remainingTokenCount,
        countTokens(skeleton.snippet.content, helper.modelName) + TOKEN_BUFFER,
      )
    : 0;

  for (const item of ranked) {
    if (remainingTokenCount <= 0) break;
    let { snippet } = item;
    const isSkeleton = item === skeleton;
    const room = () => remainingTokenCount - (isSkeleton ? 0 : reserved);
    if (isSkeleton) reserved = 0;
    if (
      item.source === "importDefinition" ||
      item.source === "rootPath" ||
      item.source === "static"
    ) {
      if (definitionsKept >= MAX_BASE_SNIPPETS) continue;
    }
    const size = countTokens(snippet.content, helper.modelName) + TOKEN_BUFFER;
    if (size <= room()) {
      chosen.push(item);
    } else if (TRIMMABLE.has(item.source)) {
      // A precise definition that is too long is worth more shortened than not at all.
      const fitted = fitSnippet(
        snippet.content,
        room() - TOKEN_BUFFER,
        (t) => countTokens(t, helper.modelName),
        helper.modelName,
      );
      if (!fitted) continue;
      snippet = { ...snippet, content: fitted };
      item.snippet = snippet;
      chosen.push(item);
      remainingTokenCount -=
        countTokens(fitted, helper.modelName) + TOKEN_BUFFER;
      if (TRIMMABLE.has(item.source)) definitionsKept++;
      continue;
    } else {
      continue; // does not fit: try the next one
    }
    remainingTokenCount -= size;
    if (TRIMMABLE.has(item.source)) definitionsKept++;
  }

  const finalSnippets: AutocompleteSnippet[] = chosen.map((c) => c.snippet);

  if (openedEnabled && remainingTokenCount > 0) {
    const processed = formatOpenedFilesContext(
      payload.recentlyOpenedFileSnippets,
      remainingTokenCount,
      helper,
      finalSnippets,
      TOKEN_BUFFER,
    );
    const opened: AutocompleteSnippet[] = [];
    for (const snippet of processed) {
      if (!isValidSnippet(snippet)) continue;
      const size =
        countTokens(snippet.content, helper.modelName) + TOKEN_BUFFER;
      if (remainingTokenCount >= size) {
        opened.push(snippet);
        remainingTokenCount -= size;
      }
    }
    return [...opened, ...promptOrder(chosen)];
  }

  return promptOrder(chosen);
};
