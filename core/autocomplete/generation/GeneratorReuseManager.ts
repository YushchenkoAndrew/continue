import { ListenableGenerator } from "./ListenableGenerator";

export class GeneratorReuseManager {
  currentGenerator: ListenableGenerator<string> | undefined;
  pendingGeneratorPrefix: string | undefined;
  pendingGeneratorScope: string | undefined;
  pendingCompletion = "";

  constructor(private readonly onError: (err: any) => void) {}

  private _createListenableGenerator(
    abortController: AbortController,
    gen: AsyncGenerator<string>,
    prefix: string,
    scope: string,
  ) {
    this.currentGenerator?.cancel();

    const listenableGen = new ListenableGenerator(
      gen,
      this.onError,
      abortController,
    );
    listenableGen.listen((chunk) => (this.pendingCompletion += chunk ?? ""));

    this.pendingGeneratorPrefix = prefix;
    this.pendingGeneratorScope = scope;
    this.pendingCompletion = "";
    this.currentGenerator = listenableGen;
  }

  /**
   * A running generation is only reused when nothing but typing at the cursor has happened:
   * same scope (file, model, language, multiline mode, code after the cursor) and a prefix that
   * extends the one it was started with and agrees with what it has produced so far.
   */
  private shouldReuseExistingGenerator(prefix: string, scope: string): boolean {
    return (
      !!this.currentGenerator &&
      this.pendingGeneratorScope === scope &&
      !!this.pendingGeneratorPrefix &&
      (this.pendingGeneratorPrefix + this.pendingCompletion).startsWith(
        prefix,
      ) &&
      // for e.g. backspace
      this.pendingGeneratorPrefix?.length <= prefix?.length
    );
  }

  async *getGenerator(
    prefix: string,
    newGenerator: (abortSignal: AbortSignal) => AsyncGenerator<string>,
    multiline: boolean,
    scope = "",
    /** false: always start a new generation (a forced request asks the model again) */
    allowReuse = true,
  ): AsyncGenerator<string> {
    // If we can't reuse, then create a new generator
    if (!allowReuse || !this.shouldReuseExistingGenerator(prefix, scope)) {
      // Create a wrapper over the current generator to fix the prompt
      const abortController = new AbortController();
      this._createListenableGenerator(
        abortController,
        newGenerator(abortController.signal),
        prefix,
        scope,
      );
    }

    // Already typed characters are those that are new in the prefix from the old generator
    let typedSinceLastGenerator =
      prefix.slice(this.pendingGeneratorPrefix?.length) || "";
    for await (let chunk of this.currentGenerator?.tee() ?? []) {
      if (!chunk) {
        continue;
      }

      // Ignore already typed characters in the completion
      while (chunk.length && typedSinceLastGenerator.length) {
        if (chunk[0] === typedSinceLastGenerator[0]) {
          typedSinceLastGenerator = typedSinceLastGenerator.slice(1);
          chunk = chunk.slice(1);
        } else {
          break;
        }
      }

      // Break at newline unless we are in multiline mode
      const newLineIndex = chunk.indexOf("\n");
      if (newLineIndex >= 0 && !multiline) {
        yield chunk.slice(0, newLineIndex);
        break;
      } else if (chunk !== "") {
        yield chunk;
      }
    }
  }
}
