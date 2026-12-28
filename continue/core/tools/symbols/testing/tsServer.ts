import ts from "typescript";

import type { LanguageQueryDocumentSymbol } from "../../..";
import { hashText } from "../../../util/textHash";

/**
 * Test support: the document symbols VS Code's TypeScript extension gives for a text. The names and
 * extents come from the real TypeScript language service; only its mapping to
 * `vscode.DocumentSymbol` is repeated here.
 */

const KINDS: Record<string, number> = {
  module: 1,
  class: 4,
  "local class": 4,
  method: 5,
  property: 6,
  getter: 6,
  setter: 6,
  constructor: 8,
  enum: 9,
  interface: 10,
  function: 11,
  "local function": 11,
  var: 12,
  let: 12,
  const: 12,
  "local var": 12,
};

export function tsDocumentSymbols(
  text: string,
  fileName = "file.ts",
): LanguageQueryDocumentSymbol[] {
  const service = ts.createLanguageService({
    getScriptFileNames: () => [fileName],
    getScriptVersion: () => "1",
    getScriptSnapshot: (n) =>
      n === fileName ? ts.ScriptSnapshot.fromString(text) : undefined,
    getCurrentDirectory: () => "/",
    getCompilationSettings: () => ({ allowJs: true, noLib: true }),
    getDefaultLibFileName: () => "lib.d.ts",
    fileExists: () => false,
    readFile: () => undefined,
  });
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest);
  const range = (span: ts.TextSpan) => {
    const a = source.getLineAndCharacterOfPosition(span.start);
    const b = source.getLineAndCharacterOfPosition(span.start + span.length);
    return {
      startLine: a.line,
      startCharacter: a.character,
      endLine: b.line,
      endCharacter: b.character,
    };
  };
  const convert = (
    item: ts.NavigationTree,
  ): LanguageQueryDocumentSymbol | undefined => {
    const children = (item.childItems ?? [])
      .map(convert)
      .filter((c): c is LanguageQueryDocumentSymbol => !!c);
    const include =
      item.kind !== "alias" &&
      !!item.text &&
      item.text !== "<function>" &&
      item.text !== "<class>";
    if (!include && children.length === 0) return undefined;
    return {
      name: item.text,
      kind: KINDS[item.kind] ?? 12,
      range: range(item.spans[0]),
      selectionRange: range(item.nameSpan ?? item.spans[0]),
      children,
    };
  };
  return (service.getNavigationTree(fileName).childItems ?? [])
    .map(convert)
    .filter((c): c is LanguageQueryDocumentSymbol => !!c)
    .sort((a, b) => a.range.startLine - b.range.startLine);
}

/** An answer to a documentSymbols query for exactly this text. */
export function symbolAnswer(
  text: string,
  symbols: LanguageQueryDocumentSymbol[],
) {
  return { supported: true, symbols, textHash: hashText(text) };
}
