import type { MessageModes, Tool } from "core";

/** How many letters have to be changed, up to `max`. */
function distance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++)
      next[j] = Math.min(
        row[j] + 1,
        next[j - 1] + 1,
        row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    row = next;
  }
  return row[b.length];
}

/**
 * Why a tool the model has called is not run: it was not among the tools of the request. A model
 * remembers names from earlier in the conversation, from another mode or from its training; what it
 * was offered now is what counts, whatever the settings of the tool itself say.
 */
export function notOffered(
  name: string,
  offered: readonly { function: { name: string } }[],
  tools: readonly Pick<Tool, "function">[],
  mode: MessageModes,
  /** Could be offered: only left out because nothing said that it is wanted (toolBudget.ts). */
  usable: ReadonlySet<string> = new Set(),
): string | undefined {
  if (offered.some((t) => t.function.name === name)) return undefined;
  // having been called is reason enough for the next request to have it (offeredTools)
  if (usable.has(name) && offered.length > 0)
    return `${name} was not in your list yet, so nothing was run. It is in the list now: look at its parameters and call it again.`;
  if (tools.some((t) => t.function.name === name)) {
    if (mode === "chat")
      return `${name} is not available in Chat mode. Answer with the tools you have, or tell the user to switch to Agent mode.`;
    if (mode === "plan")
      return `${name} is not available in Plan mode, which only reads. Nothing was run or changed. Go on with the plan, or tell the user to switch to Agent mode.`;
    return `${name} is turned off by the user. Nothing was run. Use one of the tools you have.`;
  }
  const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const near = offered
    .map((t) => t.function.name)
    .filter(
      (n) =>
        plain(n) === plain(name) ||
        distance(plain(n), plain(name), 2) <= Math.min(2, name.length / 4),
    );
  return `There is no tool named "${name.slice(0, 80)}". Nothing was run. ${
    near.length
      ? `Did you mean ${near.slice(0, 3).join(" or ")}?`
      : `Your tools: ${offered.map((t) => t.function.name).join(", ") || "none"}.`
  }`;
}
