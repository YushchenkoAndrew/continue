import { EditorState, tails } from "core/autocomplete/util/requestSnapshot";
import * as vscode from "vscode";

/**
 * The editor as a completion request sees it: document, version, cursor, and the few characters
 * around the cursor. Reads at most a few hundred characters, whatever the size of the file.
 */
export function editorStateAt(
  document: vscode.TextDocument,
  cursor: vscode.Position,
  hasSelection: boolean,
): EditorState {
  const offset = document.offsetAt(cursor);
  const before = document.getText(
    new vscode.Range(document.positionAt(Math.max(0, offset - 160)), cursor),
  );
  const after = document.getText(
    new vscode.Range(cursor, document.positionAt(offset + 80)),
  );
  return {
    uri: document.uri.toString(),
    version: document.version,
    line: cursor.line,
    character: cursor.character,
    hasSelection,
    ...tails(before, after),
    modelKey: "",
  };
}
