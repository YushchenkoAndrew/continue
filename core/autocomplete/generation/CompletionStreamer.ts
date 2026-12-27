import { CompletionOptions, ILLM } from "../..";
import { StreamTransformPipeline } from "../filtering/streamTransforms/StreamTransformPipeline";
import { AutocompleteInspector } from "../util/AutocompleteInspector";
import { completionScope, fingerprint } from "../util/completionScope";
import { HelperVars } from "../util/HelperVars";
import { promptSettingsKey } from "../util/promptSettingsKey";

import { GeneratorReuseManager } from "./GeneratorReuseManager";
import {
  InfillInput,
  InfillUnsupportedError,
  infillRefused,
  streamInfill,
} from "./nativeInfill";
import { stopAfterMaxProcessingTime } from "./utils";

export class CompletionStreamer {
  private streamTransformPipeline = new StreamTransformPipeline();
  private generatorReuseManager: GeneratorReuseManager;

  constructor(onError: (err: any) => void) {
    this.generatorReuseManager = new GeneratorReuseManager(onError);
  }

  /** Stops the running generation (used when the extension shuts down). */
  cancel() {
    this.generatorReuseManager.currentGenerator?.cancel();
  }

  async *streamCompletionWithFilters(
    token: AbortSignal,
    llm: ILLM,
    prefix: string,
    suffix: string,
    prompt: string,
    multiline: boolean,
    completionOptions: Partial<CompletionOptions> | undefined,
    helper: HelperVars,
    infill?: InfillInput,
  ) {
    // Full stop means to stop the LLM's generation, instead of just truncating the displayed completion
    const fullStop = () =>
      this.generatorReuseManager.currentGenerator?.cancel();

    // Try to reuse pending requests if what the user typed matches start of completion
    // The reuse key is the text of the file before the cursor, not the compiled prompt prefix:
    // the context header in front of it can change between keystrokes without invalidating a
    // running generation, while a change of file, model, language, multiline mode or of the code
    // after the cursor does.
    const reuseScope = [
      helper.filepath,
      completionScope(
        llm.model,
        helper.lang.name,
        multiline,
        helper.prunedSuffix,
        promptSettingsKey(helper.options, llm.model, completionOptions),
      ),
      helper.input.rewrite
        ? `rw${fingerprint(helper.input.injectDetails ?? "")}`
        : "",
    ].join("|");
    const generator = this.generatorReuseManager.getGenerator(
      helper.fullPrefix,
      (abortSignal: AbortSignal) => {
        AutocompleteInspector.get().ownRequest(abortSignal);
        const viaPrompt = () =>
          llm.supportsFim()
            ? llm.streamFim(prefix, suffix, abortSignal, completionOptions)
            : llm.streamComplete(prompt, abortSignal, {
                ...completionOptions,
                raw: true,
              });
        const generator =
          infill && helper.options.useNativeInfill && !infillRefused(llm)
            ? infillOrPrompt(
                llm,
                infill,
                abortSignal,
                { ...llm.completionOptions, ...completionOptions },
                viaPrompt,
              )
            : viaPrompt();

        /**
         * This transformer applies even on reused generator. We are deliberately
         * not using streamTransformPipeline because we want to capture and stop
         * the request even if the generator is being reused.
         */
        return helper.options.transform
          ? stopAfterMaxProcessingTime(
              generator,
              helper.options.modelTimeout * 2.5,
              fullStop,
            )
          : generator;
      },
      multiline,
      reuseScope,
      !helper.input.forced,
    );

    // LLM
    const generatorWithCancellation = async function* () {
      for await (const update of generator) {
        if (token.aborted) {
          return;
        }
        helper.timings?.firstChunk();
        yield update;
      }
    };

    const initialGenerator = generatorWithCancellation();
    const transformedGenerator = helper.options.transform
      ? this.streamTransformPipeline.transform(
          initialGenerator,
          prefix,
          suffix,
          multiline,
          completionOptions?.stop || [],
          fullStop,
          helper,
        )
      : initialGenerator;

    for await (const update of transformedGenerator) {
      yield update;
    }
  }
}

/** `/infill`, or the ordinary request when the server turns it down before sending any text. */
async function* infillOrPrompt(
  llm: ILLM,
  input: InfillInput,
  signal: AbortSignal,
  options: Partial<CompletionOptions>,
  viaPrompt: () => AsyncGenerator<string>,
): AsyncGenerator<string> {
  try {
    yield* streamInfill(llm, input, signal, options);
  } catch (e) {
    if (!(e instanceof InfillUnsupportedError)) throw e;
    console.warn(`[autocomplete] /infill not used: ${e.message}`);
    yield* viaPrompt();
  }
}
