import type { Tool } from "..";
import { ContinueError, ContinueErrorReason as Reason } from "../util/errors";

/**
 * An error as the model reads it: what went wrong, of which kind it is (that decides what is advised
 * next, see util/toolHealth.ts), and no more of it than helps. A stack, or an argument of 200,000
 * characters that is repeated in the message, only fills the context.
 */
const MOST = 2000;
const TAIL = 400;

export function shortened(message: string): string {
  const text = message
    .split("\n")
    // the way through our own code says nothing to the model
    .filter((l) => !/^\s+at .*(?:\(|:)\d*:?\d+\)?\s*$/.test(l.slice(0, 400)))
    .join("\n")
    .trim();
  return text.length <= MOST
    ? text
    : `${text.slice(0, MOST - TAIL)}\n[… ${text.length - MOST} characters left out …]\n${text.slice(-TAIL)}`;
}

const pathOf = (e: any) => (typeof e.path === "string" ? ` ${e.path}` : "");
const OF_CODE: Record<string, [Reason, (e: any) => string]> = {
  ENOENT: [
    Reason.FileNotFound,
    (e) => `There is no file or folder${pathOf(e)} (any more).`,
  ],
  ENOTDIR: [Reason.DirectoryNotFound, (e) => `Not a folder:${pathOf(e)}`],
  EISDIR: [
    Reason.InvalidArguments,
    (e) => `A folder, not a file:${pathOf(e) || " the path that was given"}`,
  ],
  EACCES: [Reason.FileNotFound, (e) => `No permission to read${pathOf(e)}.`],
  EPERM: [Reason.FileNotFound, (e) => `Not permitted:${pathOf(e)}`],
  ENAMETOOLONG: [Reason.InvalidArguments, () => "The path is too long."],
  ENOSPC: [
    Reason.FileWriteError,
    () => "The disk is full. Tell the user: nothing more can be written.",
  ],
  EMFILE: [
    Reason.Unspecified,
    () => "Too many files are open right now. Try it once more.",
  ],
};
/** A mistake in our own code, whatever the arguments were. */
const isOwnFault = (e: Error) =>
  ["TypeError", "RangeError", "ReferenceError", "SyntaxError"].includes(
    e.name,
  ) &&
  // of a pattern or a text that the model gave
  !/regular expression|JSON|Invalid URL/i.test(e.message);

export function toolError(
  e: unknown,
  tool: Pick<Tool, "function">,
): { errorMessage: string; errorReason: Reason | undefined } {
  if (e instanceof ContinueError)
    return { errorMessage: shortened(e.message), errorReason: e.reason };
  if (!(e instanceof Error))
    return { errorMessage: shortened(String(e)), errorReason: undefined };
  const known = OF_CODE[(e as any).code];
  // the message of a tool that has put it into words is better than one that is made from the code
  if (known && new RegExp(`^${(e as any).code}\\b`).test(e.message))
    return { errorMessage: known[1](e), errorReason: known[0] };
  if (isOwnFault(e)) {
    console.error(`${tool.function.name}:`, e);
    return {
      errorMessage: `${tool.function.name} failed inside of the extension (${e.name}: ${shortened(e.message).slice(0, 200)}). That is a fault of the tool: try it once with other arguments, or take another way.`,
      errorReason: Reason.Unknown,
    };
  }
  return { errorMessage: shortened(e.message), errorReason: undefined };
}
