import { SourceHit } from "./recover";
import { ImportBinding, ProviderReport, SymbolIndex } from "./types";

/**
 * Wording for what the symbol index knows, and does not know. Every line printed here comes from
 * a fact the providers actually reported (what each provider returned or why it did not, parse
 * state, reconciliation notes, import bindings) or from the text of the file; nothing is guessed.
 */

/** The outcome of looking up one name in one file. */
export type LookupStatus =
  /** Reliably identified. */
  | "FOUND"
  /** Established as absent: complete extraction, or the name is not written in the file at all. */
  | "NOT_FOUND"
  /** Neither presence nor absence could be established. */
  | "INCONCLUSIVE"
  /** Extraction failed, and the text does not settle it either. */
  | "ERROR";

/** How much of the file the extraction covered. Separate from what a lookup in it established. */
export type Coverage = "COMPLETE" | "PARTIAL" | "ERROR" | "UNSUPPORTED";

export function coverageOf(index: SymbolIndex): Coverage {
  switch (index.status) {
    case "complete":
      return "COMPLETE";
    case "partial":
      return "PARTIAL";
    case "error":
      return "ERROR";
    default:
      return "UNSUPPORTED";
  }
}

export interface LookupFacts {
  index: SymbolIndex;
  empty: boolean;
  /** Where the name is written in the file. */
  hits: SourceHit[];
  imported: boolean;
}

/**
 * The status of a name the index does not contain. Incomplete extraction alone never makes it
 * NOT_FOUND: that takes complete extraction, an import binding that says where it comes from, or
 * a text in which the name does not occur.
 */
export function statusOfMissing(f: LookupFacts): LookupStatus {
  if (f.hits.some((h) => h.kind !== "use")) return "FOUND";
  if (f.empty || f.imported || f.hits.length === 0) return "NOT_FOUND";
  if (f.index.status === "complete") return "NOT_FOUND";
  return f.index.status === "error" ? "ERROR" : "INCONCLUSIVE";
}

export function providerLabel(index: SymbolIndex): string {
  switch (index.source) {
    case "lsp":
      return "language server (document symbols)";
    case "ast":
      return `syntax tree (tree-sitter, ${index.language})`;
    case "merged":
      return `language server + syntax tree, reconciled (${index.authority === "ast" ? "syntax tree" : "language server"} authoritative)`;
    default:
      return "none available";
  }
}

function providerLine(name: string, p: ProviderReport): string {
  if (p.state === "used")
    return `  ${name}: used (${p.status ?? "complete"}, ${p.symbols ?? 0} declarations)`;
  return `  ${name}: ${p.failed ? "ERROR" : "unavailable"}${p.reason ? ` (${p.reason})` : ""}`;
}

export function lineList(hits: SourceHit[], max = 8): string {
  const shown = hits.slice(0, max).map((h) => h.line + 1);
  return `${shown.join(", ")}${hits.length > max ? `, … (${hits.length} in all)` : ""}`;
}

export interface NotFoundFacts extends LookupFacts {
  status: LookupStatus;
  symbol: string;
  displayPath: string;
  lineCount: number;
  suggestions: string[];
  importedFrom?: ImportBinding;
  /** Bindings of the name that are re-exports ("export { X } from"). */
  reexportedFrom?: ImportBinding;
}

function reason(f: NotFoundFacts): string {
  if (f.importedFrom)
    return `not declared in this file; it is imported from "${f.importedFrom.module}" (line ${f.importedFrom.line + 1})`;
  if (f.reexportedFrom)
    return `not declared in this file; it is re-exported from "${f.reexportedFrom.module}" (line ${f.reexportedFrom.line + 1})`;
  if (f.empty) return "the file is empty";
  const uses = f.hits.length
    ? `the name is only used, at line ${lineList(f.hits)}`
    : `the name is not written anywhere in the ${f.lineCount} lines of this file`;
  switch (f.status) {
    case "NOT_FOUND":
      return f.hits.length
        ? `extraction was complete and no declaration has this name; ${uses}`
        : uses;
    case "ERROR":
      return `symbol extraction failed for this file; ${uses}`;
    default:
      return `extraction was incomplete, so a declaration may have been missed; as far as the text shows, ${uses}`;
  }
}

export function notFoundReport(f: NotFoundFacts): string {
  const { index } = f;
  const imp = f.importedFrom ?? f.reexportedFrom;
  const out: string[] = [
    `Symbol: ${f.symbol}`,
    `File: ${f.displayPath}`,
    `Status: ${f.status} (${reason(f)})`,
  ];

  // How it was extracted matters only when the extraction leaves the answer open
  if (f.status === "INCONCLUSIVE" || f.status === "ERROR") {
    out.push(
      `Extraction: ${coverageOf(index)}`,
      providerLine("Language server", index.providers.lsp),
      providerLine("Syntax tree", index.providers.ast),
    );
    const reasons = [...index.diagnostics, ...index.notes];
    if (reasons.length > 0)
      out.push(
        "  Diagnostics:",
        ...reasons.slice(0, 5).map((d) => `    - ${d}`),
      );
  }

  if (imp) {
    out.push(
      `Possible declaration: in the module "${imp.module}". Resolve it with find_definition (filepath="${f.displayPath}", symbol="${imp.local}", line=${imp.line + 1}); read_symbol only reads declarations inside one file.`,
    );
  }
  if (f.suggestions.length > 0) {
    out.push(`Similar names in this file: ${f.suggestions.join(", ")}`);
  } else if (!imp && !f.empty && f.status === "NOT_FOUND") {
    out.push("No similarly named symbol exists in this file.");
  }
  return out.join("\n");
}
