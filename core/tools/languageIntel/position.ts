import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { resolveSymbol } from "../symbols/resolve";
import type { SymbolIndex } from "../symbols/types";

// This module is also bundled into the GUI (rename), so it must not import anything that needs
// Node or wasm. The symbol index is therefore supplied by the caller: core tools pass the
// reconciled index (see indexedPosition.ts); the GUI passes a language-server-only one.
export type IndexLoader = (content: string) => Promise<SymbolIndex>;

export interface PositionArgs {
  symbol?: string;
  line?: number; // 1-based
  column?: number; // 1-based
}

export interface ResolvedPosition {
  line: number; // 0-based
  character: number; // 0-based
  /** How the position was found when that deserves saying (shown with the tool's result). */
  note?: string;
}

function wordIndex(text: string, word: string, from = 0): number {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`, "g");
  re.lastIndex = from;
  const m = re.exec(text);
  return m ? m.index : -1;
}

function num(v: unknown): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const n = typeof v === "string" ? parseInt(v, 10) : (v as number);
  return Number.isFinite(n) ? Math.trunc(n as number) : undefined;
}

/**
 * Turn model-friendly arguments (symbol name and/or 1-based line/column) into a
 * 0-based provider position. A symbol name plus a line is the most reliable form.
 *
 * A symbol name alone is looked up in the symbol index and positioned on its name token; failing
 * that, on the import that binds it; failing that, on its first mention with an explicit `note`
 * saying so (the old behaviour, kept for unsupported/partial files and undeclared names).
 */
export async function resolvePositionWith(
  loadIndex: IndexLoader,
  content: string,
  args: PositionArgs,
): Promise<ResolvedPosition> {
  const lines = content.split(/\r?\n/);
  const line = num(args.line);
  const column = num(args.column);
  const symbol = typeof args.symbol === "string" ? args.symbol.trim() : "";
  const leaf =
    symbol
      .split(/[.#:]+/)
      .filter(Boolean)
      .pop() ?? "";

  if (line !== undefined && (line < 1 || line > lines.length)) {
    throw new ContinueError(
      ContinueErrorReason.InvalidLineNumber,
      `line ${line} is outside the file (${lines.length} lines).`,
    );
  }

  if (line !== undefined && column !== undefined) {
    return { line: line - 1, character: Math.max(0, column - 1) };
  }

  if (line !== undefined && leaf) {
    // Look on the given line first, then a few lines around it.
    for (const delta of [0, 1, -1, 2, -2, 3, -3]) {
      const i = line - 1 + delta;
      if (i < 0 || i >= lines.length) continue;
      const idx = wordIndex(lines[i], leaf);
      if (idx !== -1) return { line: i, character: idx };
    }
    throw new ContinueError(
      ContinueErrorReason.Unspecified,
      `Symbol "${leaf}" not found near line ${line}. Line ${line} is: ${lines[line - 1].trim().slice(0, 120)}`,
    );
  }

  if (leaf) {
    const index = await loadIndex(content);
    const res = resolveSymbol(index, symbol, index.imports);
    if (res.status === "found") {
      const at = res.match.node.selectionRange ?? res.match.node.range;
      return { line: at.startLine, character: at.startColumn };
    }
    if (res.status === "ambiguous") {
      throw new ContinueError(
        ContinueErrorReason.Unspecified,
        `"${symbol}" matches ${res.matches.length} declarations in this file: ${res.matches
          .slice(0, 8)
          .map(
            (m) =>
              `${m.node.qualifiedName} (line ${m.node.range.startLine + 1})`,
          )
          .join("; ")}. Pass a qualified name, or the line.`,
      );
    }
    // Not declared here. An imported name is positioned on its import, where the language server
    // resolves it to the declaration.
    const first = symbol.split(/[.#:]+/).filter(Boolean)[0] ?? leaf;
    const imp = index.imports?.find((i) => i.local === first && !i.reexport);
    if (imp) {
      const idx = wordIndex(lines[imp.line] ?? "", first);
      if (idx !== -1) return { line: imp.line, character: idx };
    }
    // Otherwise the position of the first mention, as before this index existed, and said so: the
    // language server still does the semantic work for whatever that mention is. Never silent:
    // the index could not place the name (unsupported or partly extracted file) or the name is
    // used here without being declared or imported (inherited member, global).
    for (let i = 0; i < lines.length; i++) {
      const idx = wordIndex(lines[i], leaf);
      if (idx !== -1) {
        const why =
          index.status === "complete"
            ? `"${leaf}" is not declared or imported in this file`
            : `the symbol index of this file is ${index.status === "unsupported" || index.status === "error" ? "unavailable" : "incomplete"}`;
        return {
          line: i,
          character: idx,
          note: `[position taken from the first mention of "${leaf}" (line ${i + 1}) because ${why}; pass line= to choose another occurrence]`,
        };
      }
    }
    throw new ContinueError(
      ContinueErrorReason.Unspecified,
      `Symbol "${symbol}" does not appear in this file${res.suggestions.length ? ` (similar: ${res.suggestions.slice(0, 5).join(", ")})` : ""}.`,
    );
  }

  throw new ContinueError(
    ContinueErrorReason.Unspecified,
    "Provide `symbol` (with `line` if the name appears several times), or both `line` and `column`.",
  );
}
