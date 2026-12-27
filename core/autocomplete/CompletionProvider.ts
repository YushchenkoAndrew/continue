import { ConfigHandler } from "../config/ConfigHandler.js";
import { IDE, ILLM } from "../index.js";
import OpenAI from "../llm/llms/OpenAI.js";
import { DEFAULT_AUTOCOMPLETE_OPTS } from "../util/parameters.js";

import { shouldCompleteMultiline } from "./classification/shouldCompleteMultiline.js";
import { ContextRetrievalService } from "./context/ContextRetrievalService.js";

import { isSecurityConcern } from "../indexing/ignore.js";
import { BracketMatchingService } from "./filtering/BracketMatchingService.js";
import { CompletionStreamer } from "./generation/CompletionStreamer.js";
import { postprocessCompletionDetailed } from "./postprocessing/index.js";
import { shouldPrefilter } from "./prefiltering/index.js";
import { getAllSnippetsBudgeted } from "./snippets/index.js";
import { renderPromptWithTokenLimit } from "./templating/index.js";
import { GetLspDefinitionsFunction } from "./types.js";
import { AutocompleteDebouncer } from "./util/AutocompleteDebouncer.js";
import {
  AutocompleteInspector,
  RequestTrace,
  TriggerReason,
} from "./util/AutocompleteInspector.js";
import { AutocompleteLoggingService } from "./util/AutocompleteLoggingService.js";
import { RequestTimings, recordTimings } from "./util/AutocompleteTimings.js";
import AutocompleteLruCache from "./util/AutocompleteLruCache.js";
import { AutocompleteModelLifecycle } from "./util/AutocompleteModelLifecycle.js";
import { completionScope } from "./util/completionScope.js";
import { promptSettingsKey } from "./util/promptSettingsKey.js";
import { HelperVars } from "./util/HelperVars.js";
import { AutocompleteInput, AutocompleteOutcome } from "./util/types.js";

// Errors that can be expected on occasion even during normal functioning should not be shown.
// Not worth disrupting the user to tell them that a single autocomplete request didn't go through
const ERRORS_TO_IGNORE = [
  // From Ollama
  "unexpected server status",
  "operation was aborted",
];

function snippetCountOf(payload: {
  rootPathSnippets: unknown[];
  importDefinitionSnippets: unknown[];
  recentlyOpenedFileSnippets: unknown[];
  fileSkeletonSnippets?: unknown[];
}): number {
  return (
    payload.rootPathSnippets.length +
    payload.importDefinitionSnippets.length +
    payload.recentlyOpenedFileSnippets.length +
    (payload.fileSkeletonSnippets?.length ?? 0)
  );
}

export class CompletionProvider {
  private autocompleteCache?: AutocompleteLruCache;
  public errorsShown: Set<string> = new Set();
  private bracketMatchingService = new BracketMatchingService();
  private debouncer = new AutocompleteDebouncer();
  private completionStreamer: CompletionStreamer;
  private loggingService = new AutocompleteLoggingService();
  private contextRetrievalService: ContextRetrievalService;
  private lifecycle = new AutocompleteModelLifecycle(() => {
    this.completionStreamer.cancel();
    this.loggingService.cancel();
  });

  constructor(
    private readonly configHandler: ConfigHandler,
    private readonly ide: IDE,
    private readonly _injectedGetLlm: () => Promise<ILLM | undefined>,
    private readonly _onError: (e: any) => void,
    private readonly getDefinitionsFromLsp: GetLspDefinitionsFunction,
  ) {
    this.completionStreamer = new CompletionStreamer(this.onError.bind(this));
    this.contextRetrievalService = new ContextRetrievalService(this.ide);
    void this.initCache();
  }

  private async initCache() {
    try {
      this.autocompleteCache = await AutocompleteLruCache.get();
    } catch (e) {
      console.error("Failed to initialize autocomplete cache:", e);
    }
  }

  /** The shared cache. Asked for each time: after dispose() the singleton is created anew. */
  private async getCache(): Promise<AutocompleteLruCache> {
    this.autocompleteCache = await AutocompleteLruCache.get();
    return this.autocompleteCache;
  }

  /** Hit rate, size and memory of the completion cache (for the inspector). */
  public async cacheStats() {
    return (await this.getCache()).stats();
  }

  private async _prepareLlm(): Promise<ILLM | undefined> {
    const llm = await this._injectedGetLlm();

    if (!llm) {
      return undefined;
    }

    // Temporary fix for JetBrains autocomplete bug as described in https://github.com/continuedev/continue/pull/3022
    if (llm.model === undefined && llm.completionOptions?.model !== undefined) {
      llm.model = llm.completionOptions.model;
    }

    // Ignore empty API keys for Mistral since we currently write
    // a template provider without one during onboarding
    if (llm.providerName === "mistral" && llm.apiKey === "") {
      return undefined;
    }

    // Set temperature (but don't override)
    if (llm.completionOptions.temperature === undefined) {
      llm.completionOptions.temperature = 0.01;
    }

    if (llm instanceof OpenAI && llm.providerName !== "openrouter") {
      llm.useLegacyCompletionsEndpoint = true;
    }

    return llm;
  }

  private onError(e: any) {
    if (
      ERRORS_TO_IGNORE.some((err) =>
        typeof e === "string" ? e.includes(err) : e?.message?.includes(err),
      )
    ) {
      return;
    }

    console.warn("Error generating autocompletion: ", e);
    if (!this.errorsShown.has(e.message)) {
      this.errorsShown.add(e.message);
      this._onError(e);
    }
  }

  // These IDE answers are needed to describe the outcome and used to be asked on every
  // completion, after generation, on the way to the screen. They do not change per request.
  private uniqueIdPromise?: Promise<string>;
  private ideInfoPromise?: ReturnType<IDE["getIdeInfo"]>;
  private repoNames = new Map<string, Promise<string | undefined>>();

  private uniqueId() {
    return (this.uniqueIdPromise ??= this.ide.getUniqueId().catch((e) => {
      this.uniqueIdPromise = undefined; // do not remember a failure
      throw e;
    }));
  }

  private ideInfo() {
    return (this.ideInfoPromise ??= this.ide.getIdeInfo().catch((e) => {
      this.ideInfoPromise = undefined;
      throw e;
    }));
  }

  private repoNameOf(filepath: string) {
    let p = this.repoNames.get(filepath);
    if (!p) {
      p = this.ide.getRepoName(filepath).catch((e) => {
        this.repoNames.delete(filepath);
        throw e;
      });
      this.repoNames.set(filepath, p);
      if (this.repoNames.size > 50) {
        this.repoNames.delete(this.repoNames.keys().next().value as string);
      }
    }
    return p;
  }

  public cancel() {
    this.loggingService.cancel();
  }

  /** Increases with every request; a request is "the newest" while it equals this. */
  private generation = 0;

  /**
   * The editor cancelled request `generation` (the user typed on, moved away, or pressed Escape).
   * A request that follows will reuse the running generation if it can, so it is not stopped at
   * once; but if no newer request has started after `graceMs`, nobody wants its answer any more
   * and the model request is aborted, so a single-slot server is free for the next thing. Before
   * this, an abandoned generation ran to its end (or until the next completion request).
   */
  private cancelIfAbandoned(generation: number, graceMs: number) {
    const timer = setTimeout(() => {
      if (this.generation === generation && !this.lifecycle.isShutdown) {
        this.completionStreamer.cancel();
      }
    }, graceMs);
    timer.unref?.();
  }

  /**
   * The extension is shutting down: stop serving requests, abort the running ones and unload the
   * autocomplete model if no other window uses it. Safe to call more than once; bounded in time.
   */
  public shutdown(): Promise<void> {
    return this.lifecycle.shutdown();
  }

  public accept(completionId: string) {
    const outcome = this.loggingService.accept(completionId);
    AutocompleteInspector.get().markAccepted(completionId);
    if (!outcome) {
      return;
    }
    this.bracketMatchingService.handleAcceptedCompletion(
      outcome.completion,
      outcome.filepath,
    );
  }

  public markDisplayed(completionId: string, outcome: AutocompleteOutcome) {
    this.loggingService.markDisplayed(completionId, outcome);
  }

  private async _getAutocompleteOptions(llm: ILLM) {
    const { config } = await this.configHandler.loadConfig();
    const options = {
      ...DEFAULT_AUTOCOMPLETE_OPTS,
      ...config?.tabAutocompleteOptions,
      ...llm.autocompleteOptions,
    };

    // Enable static contextualization if defined.
    if (config?.experimental?.enableStaticContextualization) {
      options.experimental_enableStaticContextualization = true;
    }

    return options;
  }

  public async provideInlineCompletionItems(
    input: AutocompleteInput,
    token: AbortSignal | undefined,
    force?: boolean,
  ): Promise<AutocompleteOutcome | undefined> {
    let helper: HelperVars | undefined;
    if (force) {
      input = { ...input, forced: true };
    }
    const generation = ++this.generation;
    const trigger: TriggerReason = input.rewrite
      ? "rewrite"
      : force
        ? "manual"
        : input.selectedCompletionInfo
          ? "suggest-widget"
          : "typing";
    const trace = AutocompleteInspector.get().begin(
      input.completionId,
      trigger,
    );
    try {
      if (this.lifecycle.isShutdown) {
        trace.finish("cancelled", "the extension is shutting down");
        return undefined;
      }
      // Create abort signal if not given
      if (!token) {
        const controller = this.loggingService.createAbortController(
          input.completionId,
        );
        token = controller.signal;
      }
      // A request in flight when the extension shuts down is dropped like a cancelled one
      const signal = token;
      const aborted = () => signal.aborted || this.lifecycle.isShutdown;
      const startTime = Date.now();
      const timings = new RequestTimings();
      if (input.receivedAt !== undefined) {
        timings.stages.extensionPreMs = startTime - input.receivedAt;
      }

      const llm = await this._prepareLlm();
      if (!llm) {
        trace.finish("no-model");
        return undefined;
      }

      if (isSecurityConcern(input.filepath)) {
        trace.finish("prefiltered", "file looks like it holds secrets");
        return undefined;
      }

      const options = await this._getAutocompleteOptions(llm);
      timings.stages.setupMs = timings.lap();

      // When the editor cancels this request and no newer one follows, stop the model request.
      const abandonAfterMs = Math.max(400, options.debounceDelay + 400);
      signal.addEventListener(
        "abort",
        () => this.cancelIfAbandoned(generation, abandonAfterMs),
        { once: true },
      );

      if (llm.promptTemplates?.autocomplete) {
        options.template = llm.promptTemplates.autocomplete as string;
      }

      // Read the file and cut the window around the cursor. The syntax tree is not parsed here:
      // a completion answered from the cache never needs it.
      helper = await HelperVars.create(input, options, llm.model, this.ide, {
        deferTree: true,
      });
      helper.timings = timings;
      helper.trace = trace;

      if (aborted()) {
        trace.finish("cancelled", "the editor cancelled the request");
        return undefined;
      }

      if (await shouldPrefilter(helper, this.ide)) {
        trace.finish("prefiltered", "disabled for this file or no content yet");
        return undefined;
      }
      timings.stages.parseMs = timings.lap();

      // Does the cache already know the answer? Then neither the debounce nor any context
      // gathering is needed. A forced request ("trigger autocomplete now") always asks the model.
      const cache = await this.getCache();
      cache.configure?.({
        persist: helper.options.cachePersist,
        retentionMinutes: helper.options.cacheRetentionMinutes,
      });
      const multiline =
        !helper.options.transform || shouldCompleteMultiline(helper);
      const useCache = helper.options.useCache && !input.rewrite && !force;
      const settingsKey = promptSettingsKey(
        helper.options,
        llm.model,
        llm.completionOptions,
      );
      const cacheScope = completionScope(
        llm.model,
        helper.lang.name,
        multiline,
        helper.prunedSuffix,
        settingsKey,
      );
      const cachedCompletion = useCache
        ? await cache.get(helper.prunedPrefix, cacheScope)
        : undefined;
      timings.stages.cacheMs = timings.lap();
      trace.set({
        profile: helper.options.contextProfile ?? "rich",
        promptFormat: settingsKey.split("/")[0],
      });

      let completion: string | undefined = "";
      let cacheHit = false;
      let prompt = "";
      let prefix = helper.prunedPrefix;
      let suffix = helper.prunedSuffix;
      let completionOptions: any;
      let contextTime = 0;
      let snippetPayload:
        Awaited<ReturnType<typeof getAllSnippetsBudgeted>> | undefined;
      let modelEndedAt: number | undefined;
      let postStart = 0;
      let cleanedUp: string[] = [];
      let contextFiles: string[] = [];

      if (cachedCompletion) {
        cacheHit = true;
        completion = cachedCompletion;
        // an older request still waiting to start must not start now
        this.debouncer.cancelPending();
      } else {
        // Debounce
        if (!force) {
          if (
            await this.debouncer.delayAndShouldDebounce(options.debounceDelay)
          ) {
            trace.finish("debounced");
            return undefined;
          }
        }
        timings.stages.debounceMs = timings.lap();
        if (aborted()) {
          trace.finish("cancelled", "the editor cancelled the request");
          return undefined;
        }

        const contextStart = Date.now();
        const [payload, workspaceDirs] = await Promise.all([
          getAllSnippetsBudgeted({
            helper,
            ide: this.ide,
            getDefinitionsFromLsp: this.getDefinitionsFromLsp,
            contextRetrievalService: this.contextRetrievalService,
          }),
          this.ide.getWorkspaceDirs(),
        ]);
        snippetPayload = payload;
        contextTime = Date.now() - contextStart;
        timings.stages.contextMs = timings.lap();

        // The user kept typing while context was being gathered: don't start inference.
        if (aborted()) {
          trace.finish("cancelled", "the editor cancelled the request");
          return undefined;
        }

        const rendered = renderPromptWithTokenLimit({
          snippetPayload: payload,
          workspaceDirs,
          helper,
          llm,
        });
        prompt = rendered.prompt;
        prefix = rendered.prefix;
        suffix = rendered.suffix;
        completionOptions = rendered.completionOptions;
        const infill = rendered.infill;
        contextFiles = rendered.contextFiles;
        timings.stages.promptMs = timings.lap();
        trace.set({ promptTokensEstimate: Math.round(prompt.length / 3.5) });

        if (this.lifecycle.isShutdown) {
          trace.finish("cancelled", "the extension is shutting down");
          return undefined; // no new inference once shutdown has begun
        }
        this.lifecycle.use(llm);
        timings.submitted();
        const completionStream =
          this.completionStreamer.streamCompletionWithFilters(
            token,
            llm,
            prefix,
            suffix,
            prompt,
            multiline,
            completionOptions,
            helper,
            infill,
          );

        for await (const update of completionStream) {
          completion += update;
        }

        modelEndedAt = timings.now();

        // Don't postprocess if aborted
        if (aborted()) {
          trace.finish("cancelled", "the editor cancelled the request");
          return undefined;
        }
        postStart = timings.now();

        if (helper.options.transform) {
          const processed = postprocessCompletionDetailed({
            completion,
            prefix: helper.prunedPrefix,
            suffix: helper.prunedSuffix,
            filepath: helper.filepath,
            llm,
          });
          completion = processed.completion;
          cleanedUp = processed.changes;
          if (!completion) {
            trace.finish(
              processed.discarded ? "discarded" : "no-completion",
              processed.discarded,
            );
            return undefined;
          }
        }
      }

      if (!completion) {
        trace.finish("no-completion", "the model returned an empty answer");
        return undefined;
      }

      const timingSummary = timings.finish({
        cacheHit,
        snippetCount: snippetPayload ? snippetCountOf(snippetPayload) : 0,
        strategy: helper.strategy?.kind ?? "generic",
        modelEndedAt,
        postMs: postStart ? timings.now() - postStart : undefined,
      });
      recordTimings(timingSummary);
      AutocompleteInspector.get().recordLatency(timingSummary.totalMs);

      const outcome: AutocompleteOutcome = {
        timings: timingSummary,
        time: Date.now() - startTime,
        contextTime,
        completion,
        prefix,
        suffix,
        prompt,
        modelProvider: llm.underlyingProviderName,
        modelName: llm.model,
        completionOptions,
        cacheHit,
        filepath: helper.filepath,
        numLines: completion.split("\n").length,
        completionId: helper.input.completionId,
        gitRepo: await this.repoNameOf(helper.filepath),
        uniqueId: await this.uniqueId(),
        timestamp: new Date().toISOString(),
        ...helper.options,
      };

      if (options.experimental_enableStaticContextualization) {
        outcome.enabledStaticContextualization = true;
      }

      if (aborted()) {
        trace.finish("cancelled", "the editor cancelled the request");
        return undefined; // shutting down: nothing may reach the editor
      }

      if (!outcome.cacheHit && options.useCache && !input.rewrite) {
        void cache
          .put(
            helper.prunedPrefix,
            outcome.completion,
            cacheScope,
            contextFiles,
          )
          .catch((e) => console.warn(`Failed to save to cache: ${e.message}`));
      }

      const ideType = (await this.ideInfo()).ideType;
      if (ideType === "jetbrains") {
        this.markDisplayed(input.completionId, outcome);
      }

      trace.set({
        strategy: helper.strategy?.kind ?? "generic",
        stages: timingSummary,
        completionChars: completion.length,
        completionLines: outcome.numLines,
        cleanedUp,
        cacheHit,
      });
      trace.finish(cacheHit ? "cache-hit" : "returned");
      return outcome;
    } catch (e: any) {
      trace.finish("error", String(e?.name ?? "Error"));
      this.onError(e);
    } finally {
      // A request that ended in any other way than the paths above (an early return that did not
      // name a reason) is recorded as cancelled; finish() ignores a second call.
      trace.finish("cancelled");
      helper?.dispose();
      this.loggingService.deleteAbortController(input.completionId);
    }
  }

  public async dispose() {
    if (this.autocompleteCache) {
      await this.autocompleteCache.close();
    }
  }
}
