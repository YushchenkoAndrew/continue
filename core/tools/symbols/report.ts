import { ImportBinding, ProviderReport, SymbolIndex } from "./types";

/**
 * Wording for what the symbol index knows, and does not know. Every line printed here comes from
 * a fact the providers actually reported (what each provider returned or why it did not, parse
 * state, reconciliation notes, import bindings); nothing is guessed.
 *
 * A "not found" is only definitive when the extraction was complete. Otherwise it is inconclusive
 * and says so.
 */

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
  return `  ${name}: unavailable${p.reason ? ` (${p.reason})` : ""}`;
}

export interface NotFoundFacts {
  symbol: string;
  displayPath: string;
  index: SymbolIndex;
  empty: boolean;
  suggestions: string[];
  importedFrom?: ImportBinding;
  /** Bindings of the name that are re-exports ("export { X } from"). */
  reexportedFrom?: ImportBinding;
}

export function notFoundReport(f: NotFoundFacts): string {
  const out: string[] = [`Symbol: ${f.symbol}`, `File: ${f.displayPath}`];
  const { index } = f;
  const imp = f.importedFrom ?? f.reexportedFrom;

  if (f.importedFrom) {
    out.push(
      `Status: not declared in this file; it is imported from "${f.importedFrom.module}" (line ${f.importedFrom.line + 1})`,
    );
  } else if (f.reexportedFrom) {
    out.push(
      `Status: not declared in this file; it is re-exported from "${f.reexportedFrom.module}" (line ${f.reexportedFrom.line + 1})`,
    );
  } else if (f.empty) {
    out.push("Status: not found (the file is empty)");
  } else if (index.status === "unsupported") {
    out.push(
      "Status: INCONCLUSIVE (no symbol provider can read this file, so nothing can be said about what it declares)",
    );
  } else if (index.status === "partial") {
    out.push(
      "Status: INCONCLUSIVE (not found in the symbols extracted, but extraction was incomplete; the symbol may exist)",
    );
  } else {
    out.push("Status: not declared in this file");
  }

  out.push(
    "Extraction:",
    providerLine("Language server", index.providers.lsp),
    providerLine("Syntax tree", index.providers.ast),
  );
  if (
    index.providers.lsp.state === "used" &&
    index.providers.ast.state === "unavailable" &&
    index.status === "complete"
  ) {
    out.push("  Cross-check: none (only the language server answered)");
  }
  out.push(
    `  File parsing: ${index.status === "unsupported" ? "not performed" : index.status}`,
  );
  const reasons = [...index.diagnostics, ...index.notes];
  if (reasons.length > 0)
    out.push("  Diagnostics:", ...reasons.slice(0, 8).map((d) => `    - ${d}`));

  if (imp) {
    out.push(
      `Possible declaration: in the module "${imp.module}". Resolve it with find_definition (filepath="${f.displayPath}", symbol="${imp.local}", line=${imp.line + 1}); read_symbol only reads declarations inside one file.`,
    );
  }
  if (f.suggestions.length > 0) {
    out.push(`Similar names in this file: ${f.suggestions.join(", ")}`);
  } else if (!imp && index.all.length > 0 && index.status === "complete") {
    out.push(
      "No similarly named symbol exists in this file. Use file_outline to list what it declares.",
    );
  }
  if (index.status !== "complete" && !f.importedFrom && !f.reexportedFrom) {
    out.push(
      "Use read_file with startLine/endLine (around the diagnostics above, if they name lines) to inspect the file directly.",
    );
  }
  return out.join("\n");
}
