import { CompletionOptions, TabAutocompleteOptions } from "../..";
import { promptFormatId } from "../templating";

import { fingerprint } from "./completionScope";

/**
 * Everything besides the model and the code around the cursor that changes what a completion
 * would be: the prompt format, the context profile, the stop sequences and the generation limits.
 * It is part of the cache scope and of the key under which a running generation can be reused.
 */
export function promptSettingsKey(
  options: Pick<
    TabAutocompleteOptions,
    | "template"
    | "fimFormat"
    | "contextProfile"
    | "maxPromptTokens"
    | "useNativeInfill"
  >,
  model: string,
  completionOptions?: Partial<CompletionOptions>,
): string {
  const gen = [
    completionOptions?.temperature ?? "",
    completionOptions?.maxTokens ?? "",
    fingerprint((completionOptions?.stop ?? []).join("\u0001")),
  ].join(",");
  return [
    options.useNativeInfill ? "infill" : promptFormatId(options, model),
    options.contextProfile ?? "rich",
    options.maxPromptTokens,
    gen,
  ].join("/");
}
