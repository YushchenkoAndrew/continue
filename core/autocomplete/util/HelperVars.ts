import { IDE, TabAutocompleteOptions } from "../..";
import {
  AutocompleteLanguageInfo,
  languageForFilepath,
} from "../constants/AutocompleteLanguageInfo";
import { CompletionStrategy, detectStrategy } from "../context/strategy";
import { constructInitialPrefixSuffix } from "../templating/constructPrefixSuffix";

import { RequestTrace } from "./AutocompleteInspector";
import { RequestTimings, countTokensTimed } from "./AutocompleteTimings";
import { pruneLinesFromBottomFast, pruneLinesFromTopFast } from "./prune";
import { AstPath, getAst, getTreePathAtCursor } from "./ast";
import { AutocompleteInput } from "./types";

/**
 * A collection of variables that are often accessed throughout the autocomplete pipeline
 * It's noisy to re-calculate all the time or inject them into each function
 */
export class HelperVars {
  lang: AutocompleteLanguageInfo;
  treePath: AstPath | undefined;
  workspaceUris: string[] = [];
  /** Stage timings of this request (set by the provider). */
  timings?: RequestTimings;
  /** What the inspector records about this request (set by the provider). */
  trace?: RequestTrace;

  private _strategy: { value: CompletionStrategy | undefined } | undefined;
  private _fileContents: string | undefined;
  private _fileLines: string[] | undefined;
  private _fullPrefix: string | undefined;
  private _fullSuffix: string | undefined;
  private _prunedPrefix: string | undefined;
  private _prunedSuffix: string | undefined;
  private tree: { delete?: () => void } | undefined;
  private pending: Promise<unknown>[] = [];
  private disposed = false;

  private constructor(
    public readonly input: AutocompleteInput,
    public readonly options: TabAutocompleteOptions,
    public readonly modelName: string,
    private readonly ide: IDE,
  ) {
    this.lang = languageForFilepath(input.filepath);
  }

  private treeParsed?: Promise<void>;

  /**
   * Parse the file for the syntax-tree path at the cursor. Done lazily (and once): a completion
   * answered from the cache never needs it, and on a large file it is the most expensive step
   * before the model request. Callers that read `treePath` await this first.
   */
  ensureTree(): Promise<void> {
    return (this.treeParsed ??= this.parseTree());
  }

  private async parseTree() {
    if (this.disposed) {
      return;
    }
    try {
      const ast = await getAst(
        this.filepath,
        this.fullPrefix + this.fullSuffix,
      );
      if (ast) {
        if (this.disposed) {
          ast.delete?.();
          return;
        }
        this.tree = ast;
        this.treePath = await getTreePathAtCursor(ast, this.fullPrefix.length);
      }
    } catch (e) {
      console.error("Failed to parse AST", e);
    }
  }

  private async init(parseTree: boolean) {
    // Don't do anything if already initialized
    if (this._fileContents !== undefined) {
      return;
    }
    this.workspaceUris = await this.ide.getWorkspaceDirs();

    this._fileContents =
      this.input.manuallyPassFileContents ??
      (await this.ide.readFile(this.filepath));

    this._fileLines = this._fileContents.split("\n");

    // Construct full prefix/suffix (a few edge cases handled in here)
    const { prefix: fullPrefix, suffix: fullSuffix } =
      constructInitialPrefixSuffix(this.input, this._fileContents);
    this._fullPrefix = fullPrefix;
    this._fullSuffix = fullSuffix;

    const { prunedPrefix, prunedSuffix } = this.prunePrefixSuffix();
    this._prunedPrefix = prunedPrefix;
    this._prunedSuffix = prunedSuffix;

    if (parseTree) {
      await this.ensureTree();
    }
  }

  static async create(
    input: AutocompleteInput,
    options: TabAutocompleteOptions,
    modelName: string,
    ide: IDE,
    settings: { deferTree?: boolean } = {},
  ): Promise<HelperVars> {
    const instance = new HelperVars(input, options, modelName, ide);
    await instance.init(!settings.deferTree);
    return instance;
  }

  prunePrefixSuffix() {
    // Construct basic prefix
    const maxPrefixTokens =
      this.options.maxPromptTokens * this.options.prefixPercentage;
    const prunedPrefix = pruneLinesFromTopFast(
      this.fullPrefix,
      maxPrefixTokens,
      this.modelName,
    );

    // Construct suffix
    const maxSuffixTokens = Math.min(
      this.options.maxPromptTokens -
        countTokensTimed(prunedPrefix, this.modelName),
      this.options.maxSuffixPercentage * this.options.maxPromptTokens,
    );
    const prunedSuffix = pruneLinesFromBottomFast(
      this.fullSuffix,
      maxSuffixTokens,
      this.modelName,
    );

    return {
      prunedPrefix,
      prunedSuffix,
    };
  }

  /**
   * Register work that may still read `treePath` after the request has moved on (e.g. a context
   * source that outlived its time budget). The tree is only freed once all of it has settled.
   */
  trackPending(work: Promise<unknown>) {
    this.pending.push(work.catch(() => undefined));
  }

  /**
   * Parse trees live in WASM memory and are not garbage collected. Free this request's tree once
   * nothing can be using it any more.
   */
  dispose() {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    const tree = this.tree;
    this.tree = undefined;
    if (!tree) {
      return;
    }
    void Promise.all(this.pending).then(() => {
      try {
        tree.delete?.();
      } catch {
        // already freed
      }
      this.treePath = undefined;
    });
  }

  // Fast access
  /** What is being typed at the cursor (see context/strategy.ts); undefined = generic. */
  get strategy(): CompletionStrategy | undefined {
    if (!this._strategy) {
      const prefix = this.fullPrefix;
      const suffix = this.fullSuffix;
      const lineStart = prefix.lastIndexOf("\n") + 1;
      const lineEnd = suffix.indexOf("\n");
      this._strategy = {
        value: detectStrategy(
          this.filepath,
          prefix.slice(lineStart),
          lineEnd < 0 ? suffix : suffix.slice(0, lineEnd),
          this.fileContents,
        ),
      };
    }
    return this._strategy.value;
  }

  get filepath() {
    return this.input.filepath;
  }
  get pos() {
    return this.input.pos;
  }

  get prunedCaretWindow() {
    return this.prunedPrefix + this.prunedSuffix;
  }

  // Getters for lazy access
  get fileContents(): string {
    if (this._fileContents === undefined) {
      throw new Error(
        "HelperVars must be initialized before accessing fileContents",
      );
    }
    return this._fileContents;
  }

  get fileLines(): string[] {
    if (this._fileLines === undefined) {
      throw new Error(
        "HelperVars must be initialized before accessing fileLines",
      );
    }
    return this._fileLines;
  }

  get fullPrefix(): string {
    if (this._fullPrefix === undefined) {
      throw new Error(
        "HelperVars must be initialized before accessing fullPrefix",
      );
    }
    return this._fullPrefix;
  }

  get fullSuffix(): string {
    if (this._fullSuffix === undefined) {
      throw new Error(
        "HelperVars must be initialized before accessing fullSuffix",
      );
    }
    return this._fullSuffix;
  }

  get prunedPrefix(): string {
    if (this._prunedPrefix === undefined) {
      throw new Error(
        "HelperVars must be initialized before accessing prunedPrefix",
      );
    }
    return this._prunedPrefix;
  }

  get prunedSuffix(): string {
    if (this._prunedSuffix === undefined) {
      throw new Error(
        "HelperVars must be initialized before accessing prunedSuffix",
      );
    }
    return this._prunedSuffix;
  }
}
