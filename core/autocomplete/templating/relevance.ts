import { pruneLinesFromBottomFast } from "../util/prune";
import {
  AutocompleteSnippet,
  AutocompleteSnippetType,
} from "../snippets/types";

/**
 * Deterministic relevance for the snippets gathered around a completion. No model, no search:
 * the score comes from where a snippet came from and, for definitions, how close to the cursor
 * the symbol it defines is used. Higher is more relevant.
 *
 *   definition of a symbol at/near the cursor   90 + 0..9   (import definitions)
 *   current-file skeleton (enclosing scope)     80
 *   definitions from the enclosing signature    70           (root path)
 *   static context                              60
 *   recently edited / visited ranges            40 / 30      (dead in this fork, kept for order)
 *   clipboard                                   20
 *   recently opened file                        10
 *   git diff                                     5
 *
 * Equal scores keep the order they were gathered in, so identical input always produces an
 * identical prompt (which also keeps the model server's prompt cache valid).
 */
export type SnippetSource =
  | "importDefinition"
  | "skeleton"
  | "rootPath"
  | "static"
  | "recentlyEdited"
  | "recentlyVisited"
  | "clipboard"
  | "recentlyOpened"
  | "diff";

export const SOURCE_SCORE: Record<SnippetSource, number> = {
  importDefinition: 90,
  skeleton: 80,
  rootPath: 70,
  static: 60,
  recentlyEdited: 40,
  recentlyVisited: 30,
  clipboard: 20,
  recentlyOpened: 10,
  diff: 5,
};

/** Sources whose snippets are precise enough to be shortened to fit instead of being dropped. */
export const TRIMMABLE: ReadonlySet<SnippetSource> = new Set([
  "importDefinition",
  "rootPath",
  "static",
]);

export interface ScoredSnippet {
  snippet: AutocompleteSnippet;
  source: SnippetSource;
  score: number;
  /** Position in the order the snippets were gathered: the tie-breaker. */
  order: number;
}

export function rankSnippets(candidates: ScoredSnippet[]): ScoredSnippet[] {
  return [...candidates].sort((a, b) => b.score - a.score || a.order - b.order);
}

function lineSet(text: string): Set<string> {
  const set = new Set<string>();
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (t) set.add(t);
  }
  return set;
}

function pathOf(s: AutocompleteSnippet): string | undefined {
  return s.type === AutocompleteSnippetType.Code ||
    s.type === AutocompleteSnippetType.Static
    ? s.filepath
    : undefined;
}

/**
 * Drops a snippet when most of its lines are already in a higher-ranked snippet of the same file
 * (overlapping ranges of one definition, the same definition found by two sources).
 */
export function dropOverlapping(
  ranked: ScoredSnippet[],
  threshold = 0.6,
): ScoredSnippet[] {
  const kept: { item: ScoredSnippet; path?: string; lines: Set<string> }[] = [];
  for (const item of ranked) {
    const path = pathOf(item.snippet);
    const lines = path ? lineSet(item.snippet.content) : new Set<string>();
    let overlapped = false;
    if (path && lines.size > 0) {
      for (const k of kept) {
        if (k.path !== path) continue;
        let shared = 0;
        for (const l of lines) if (k.lines.has(l)) shared++;
        if (shared / lines.size >= threshold) {
          overlapped = true;
          break;
        }
      }
    }
    if (!overlapped) kept.push({ item, path, lines });
  }
  return kept.map((k) => k.item);
}

const INDENT = /^[ \t]*/;
const width = (line: string) =>
  INDENT.exec(line)?.[0].replace(/\t/g, "    ").length ?? 0;

/**
 * A class or interface is mostly method bodies. For the model, the declaration line and the
 * members' first lines are what matters, so keep the lines at the declaration level and the
 * member level and drop what is nested deeper. Works from indentation only.
 */
export function compactDefinition(content: string): string {
  const lines = content.split("\n");
  const first = lines.findIndex((l) => l.trim() !== "");
  if (first < 0) return content;
  const base = width(lines[first]);
  // member level: indentation of the first non-blank line that is deeper than the declaration
  let member = -1;
  for (let i = first + 1; i < lines.length; i++) {
    if (lines[i].trim() === "") continue;
    const w = width(lines[i]);
    if (w > base) {
      member = w;
      break;
    }
  }
  if (member < 0) return content;
  const closer = /^[}\])]+[;,]?$/;
  const kept = lines.filter((l) => {
    const t = l.trim();
    if (t === "") return false;
    const w = width(l);
    // the bodies are gone, so the closers of the members' bodies would only mislead
    return w < member || (w === member && !closer.test(t));
  });
  return kept.join("\n");
}

/**
 * Shortens a trimmable snippet to at most `maxTokens` (member outline first, then the head).
 * Returns undefined when too little room is left to be useful.
 */
export function fitSnippet(
  content: string,
  maxTokens: number,
  count: (text: string) => number,
  modelName: string,
  minTokens = 60,
): string | undefined {
  if (maxTokens < minTokens) return undefined;
  let text = content;
  if (count(text) > maxTokens) {
    text = compactDefinition(text);
  }
  if (count(text) > maxTokens) {
    text = pruneLinesFromBottomFast(text, maxTokens, modelName);
  }
  return text.trim() === "" ? undefined : text;
}
