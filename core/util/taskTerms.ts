/** Paths and names in the words of a request. No Node or IDE imports: used in the chat as well. */

export const STOP = new Set([
  "the",
  "and",
  "for",
  "with",
  "this",
  "that",
  "from",
  "into",
  "add",
  "fix",
  "make",
  "use",
  "new",
  "when",
  "should",
  "need",
  "please",
  "update",
  "change",
  "implement",
  "function",
  "class",
  "file",
  "code",
]);

/** Identifier-like and path-like tokens mentioned in the task text. */
export function extractTaskTerms(task: string): {
  paths: string[];
  identifiers: string[];
} {
  const paths = [...task.matchAll(/(?<![\w@./-])[\w@./-]+\.[a-z]{1,5}\b/gi)]
    .map((m) => m[0])
    .filter(
      (p) =>
        p.includes("/") ||
        /\.(ts|tsx|js|jsx|py|go|rs|java|kt|rb|php|cs|json|md|ya?ml)$/i.test(p),
    );
  const ids = new Set<string>();
  for (const m of task.matchAll(/`([^`\s]{2,60})`/g)) ids.add(m[1]);
  for (const m of task.matchAll(
    /\b([A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+|[a-z]+(?:[A-Z][a-z0-9]*)+|[a-z0-9]+(?:_[a-z0-9]+)+)\b/g,
  ))
    ids.add(m[1]);
  return {
    paths: [...new Set(paths)],
    identifiers: [...ids]
      .filter((i) => !STOP.has(i.toLowerCase()))
      .slice(0, 12),
  };
}
