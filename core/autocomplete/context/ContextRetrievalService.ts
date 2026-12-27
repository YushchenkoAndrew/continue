import { IDE } from "../..";
import {
  AutocompleteCodeSnippet,
  AutocompleteSnippetType,
  AutocompleteStaticSnippet,
} from "../snippets/types";
import { HelperVars } from "../util/HelperVars";

import { ImportDefinitionsService } from "./ImportDefinitionsService";
import { getSymbolsForSnippet } from "./ranking";
import { RootPathContextService } from "./root-path-context/RootPathContextService";
import { StaticContextService } from "./static-context/StaticContextService";

/** The last `n` lines of `text` without splitting the whole text (files can be large). */
function lastLines(text: string, n: number): string {
  let idx = text.length;
  for (let i = 0; i < n; i++) {
    const found = text.lastIndexOf("\n", idx - 1);
    if (found < 0) return text;
    idx = found;
  }
  return text.slice(idx + 1);
}

/** The first `n` lines of `text` without splitting the whole text. */
function firstLines(text: string, n: number): string {
  let idx = -1;
  for (let i = 0; i < n; i++) {
    const found = text.indexOf("\n", idx + 1);
    if (found < 0) return text;
    idx = found;
  }
  return text.slice(0, idx);
}

export class ContextRetrievalService {
  private importDefinitionsService: ImportDefinitionsService;
  private rootPathContextService: RootPathContextService;
  private staticContextService: StaticContextService;

  constructor(private readonly ide: IDE) {
    this.importDefinitionsService = new ImportDefinitionsService(this.ide);
    this.rootPathContextService = new RootPathContextService(
      this.importDefinitionsService,
      this.ide,
    );
    this.staticContextService = new StaticContextService(this.ide);
  }

  /**
   * Definitions of imported symbols used around the cursor. Each snippet carries `relevance`
   * (0-9): a symbol on the line being typed outranks one a few lines up, which outranks one just
   * below. `extraSymbols` are names a completion strategy knows matter (e.g. the type of the
   * receiver in `this.userService.`); they rank with the symbols on the current line.
   */
  public async getSnippetsFromImportDefinitions(
    helper: HelperVars,
    extraSymbols: string[] = [],
  ): Promise<AutocompleteCodeSnippet[]> {
    if (
      helper.options.useImports === false ||
      helper.strategy?.kind === "import"
    ) {
      return []; // an import line needs neither the definitions nor the lookups behind them
    }

    const importSnippets: AutocompleteCodeSnippet[] = [];
    const fileInfo = this.importDefinitionsService.get(helper.filepath);
    if (!fileInfo) {
      return importSnippets;
    }
    const { imports } = fileInfo;

    const keywords = new Set(helper.lang.topLevelKeywords);
    const currentLine = lastLines(helper.fullPrefix, 1);
    const above = lastLines(helper.fullPrefix, 5);
    const below = firstLines(helper.fullSuffix, 3);

    // symbol -> how close to the cursor it is used
    const proximity = new Map<string, number>();
    const note = (text: string, value: number) => {
      for (const symbol of getSymbolsForSnippet(text)) {
        if (keywords.has(symbol)) continue;
        proximity.set(symbol, Math.max(proximity.get(symbol) ?? 0, value));
      }
    };
    note(below, 4);
    note(above, 6);
    note(currentLine, 9);
    for (const symbol of [
      ...extraSymbols,
      ...(helper.strategy?.symbols ?? []),
    ]) {
      proximity.set(symbol, 9);
    }
    const strategy = helper.strategy;
    if (strategy?.kind === "type") {
      // type position: the imported types, those matching what is already typed first
      const typed = strategy.typePrefix ?? "";
      const types = Object.keys(imports)
        .filter((name) => /^[A-Z]/.test(name))
        .sort(
          (a, b) => Number(b.startsWith(typed)) - Number(a.startsWith(typed)),
        )
        .slice(0, 4);
      for (const name of types) {
        proximity.set(
          name,
          Math.max(proximity.get(name) ?? 0, name.startsWith(typed) ? 8 : 7),
        );
      }
    }

    // nearest first; equal distance keeps the order of appearance (Map preserves it)
    const symbols = [...proximity.entries()]
      .map(([symbol, value], i) => ({ symbol, value, i }))
      .sort((x, y) => y.value - x.value || x.i - y.i);

    const seen = new Set<string>();
    for (const { symbol, value } of symbols) {
      const rifs = imports[symbol];
      if (!Array.isArray(rifs)) continue;
      for (const rif of rifs) {
        // the same definition reached through two imported names is sent once
        const key = `${rif.filepath}:${rif.range.start.line}:${rif.range.end.line}`;
        if (seen.has(key)) continue;
        seen.add(key);
        importSnippets.push({
          filepath: rif.filepath,
          content: rif.contents,
          type: AutocompleteSnippetType.Code,
          relevance: value,
        });
      }
    }

    return importSnippets;
  }

  public async getRootPathSnippets(
    helper: HelperVars,
  ): Promise<AutocompleteCodeSnippet[]> {
    if (helper.strategy?.kind === "import") {
      return [];
    }
    await helper.ensureTree();
    if (!helper.treePath) {
      return [];
    }

    return this.rootPathContextService.getContextForPath(
      helper.filepath,
      helper.treePath,
    );
  }

  public async getStaticContextSnippets(
    helper: HelperVars,
  ): Promise<AutocompleteStaticSnippet[]> {
    return this.staticContextService.getContext(helper);
  }

  /**
   * Initialize the import definitions cache for a file.
   * This is normally done automatically when the active text editor changes,
   * but needs to be called manually when using context fetching outside the normal flow.
   */
  public async initializeForFile(filepath: string): Promise<void> {
    try {
      await (this.importDefinitionsService as any).cache.initKey(filepath);
    } catch (e) {
      console.warn(
        `Failed to initialize import definitions cache for ${filepath}:`,
        e,
      );
    }
  }
}
