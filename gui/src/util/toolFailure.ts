import { BuiltInToolNames } from "core/tools/builtIn";
import type { ErrorCategory } from "core/util/toolHealth";
import { isEditTool } from "./toolCallState";

/** The change was there already: nothing went wrong, and there is nothing to try again. */
export const isAlreadyDone = (message: string) =>
  /nothing is left to change|^Nothing to do:|it is done: go on/.test(message);

/**
 * What the model reads when a tool failed. An edit that failed says itself what to correct;
 * "try something else" next to it would send the model away from an edit that is nearly right.
 */
export function failureText(
  name: string,
  message: string,
  category?: ErrorCategory,
): string {
  const text = `${name} failed with the message: ${message}`;
  return isEditTool(name) || name === BuiltInToolNames.CreateNewFile
    ? text
    : category === "invalid-arguments"
      ? // "something else" would send it away from a call that is nearly right
        `${text}\n\nCorrect the arguments and call it again.`
      : `${text}\n\nPlease try something else or request further instructions.`;
}
