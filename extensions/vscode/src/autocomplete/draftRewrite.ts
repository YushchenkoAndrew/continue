import * as vscode from "vscode";

const MAX_DRAFT_LINES = 60;
const MAX_HINT_CHARS = 2000;
const ARM_TTL_MS = 10_000;
const MAX_PENDING = 8;
const VISIBLE_CONTEXT_KEY = "continue.draftRewriteVisible";

export interface Draft {
  uri: string;
  startLine: number;
  endLine: number;
  /** Exact text of the draft lines, used to make sure nothing changed before deleting. */
  text: string;
}

/**
 * Finds the code the user wants rewritten: the selected lines, or else the block of
 * consecutive non-blank lines that ends at (or just above) the cursor.
 */
export function findDraft(editor: vscode.TextEditor): Draft | undefined {
  const doc = editor.document;
  const sel = editor.selection;
  const blank = (line: number) => doc.lineAt(line).text.trim() === "";

  let start: number;
  let end: number;
  if (!sel.isEmpty) {
    start = sel.start.line;
    end = sel.end.line;
    if (sel.end.character === 0 && end > start) {
      end--;
    }
  } else {
    end = sel.active.line;
    // the cursor may sit on a blank line right under the draft
    while (end > 0 && blank(end) && sel.active.line - end < 2) {
      end--;
    }
    start = end;
    while (
      start > 0 &&
      !blank(start - 1) &&
      end - start + 1 < MAX_DRAFT_LINES
    ) {
      start--;
    }
  }
  while (start < end && blank(start)) start++;
  while (end > start && blank(end)) end--;
  if (blank(start)) {
    return undefined;
  }

  const range = new vscode.Range(start, 0, end, doc.lineAt(end).text.length);
  return {
    uri: doc.uri.toString(),
    startLine: start,
    endLine: end,
    text: doc.getText(range),
  };
}

/** Prompt note: the draft as comments, so the model sees what the user was after. */
export function draftHint(draft: Draft): string {
  const text =
    draft.text.length > MAX_HINT_CHARS
      ? draft.text.slice(0, MAX_HINT_CHARS)
      : draft.text;
  return `Replace this draft with a correct, complete implementation:\n${text}`;
}

/**
 * "Rewrite with autocomplete": the suggestion replaces the user's draft instead of
 * being added next to it. While the suggestion is visible the draft is struck through;
 * accepting inserts the suggestion and deletes the draft in one step.
 */
export class DraftRewrite {
  private static armed: { draft: Draft; at: number } | undefined;
  private static pending = new Map<string, Draft>();
  private static decoration: vscode.TextEditorDecorationType | undefined;
  private static shownIn: vscode.TextEditor | undefined;
  private static listening = false;

  /** Command entry: pick the draft, put the cursor at its end and ask for a suggestion. */
  static async start(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      return;
    }
    const draft = findDraft(editor);
    if (!draft) {
      vscode.window.showInformationMessage(
        "Nothing to rewrite: put the cursor in or right under the code you wrote, or select it.",
      );
      return;
    }
    this.armed = { draft, at: Date.now() };
    const end = editor.document.lineAt(draft.endLine).range.end;
    editor.selection = new vscode.Selection(end, end);
    await vscode.commands.executeCommand("editor.action.inlineSuggest.hide");
    await vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
  }

  /** The provider calls this on an explicit trigger. One-shot. */
  static take(document: vscode.TextDocument): Draft | undefined {
    const armed = this.armed;
    this.armed = undefined;
    if (
      !armed ||
      Date.now() - armed.at > ARM_TTL_MS ||
      armed.draft.uri !== document.uri.toString()
    ) {
      return undefined;
    }
    return armed.draft;
  }

  /** Remember the draft for this suggestion and strike it through while it is shown. */
  static show(
    editor: vscode.TextEditor,
    draft: Draft,
    completionId: string,
  ): void {
    this.listen();
    this.pending.set(completionId, draft);
    if (this.pending.size > MAX_PENDING) {
      this.pending.delete(this.pending.keys().next().value as string);
    }
    this.decoration ??= vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      opacity: "0.55",
      textDecoration: "line-through",
      backgroundColor: new vscode.ThemeColor(
        "diffEditor.removedLineBackground",
      ),
    });
    this.clear();
    editor.setDecorations(this.decoration, [
      new vscode.Range(draft.startLine, 0, draft.endLine, 0),
    ]);
    this.shownIn = editor;
    void vscode.commands.executeCommand(
      "setContext",
      VISIBLE_CONTEXT_KEY,
      true,
    );
  }

  /** Remove the strike-through (suggestion gone, accepted or dismissed). */
  static clear(): void {
    if (this.shownIn && this.decoration) {
      this.shownIn.setDecorations(this.decoration, []);
    }
    if (this.shownIn) {
      void vscode.commands.executeCommand(
        "setContext",
        VISIBLE_CONTEXT_KEY,
        false,
      );
    }
    this.shownIn = undefined;
  }

  /** Escape while the preview is up: drop the preview and the suggestion together. */
  static async dismiss(): Promise<void> {
    this.clear();
    await vscode.commands.executeCommand("editor.action.inlineSuggest.hide");
  }

  /** Runs after the suggestion was accepted: delete the draft it replaces. */
  static async onAccept(completionId: string): Promise<void> {
    const draft = this.pending.get(completionId);
    if (!draft) {
      return;
    }
    this.pending.delete(completionId);
    this.clear();

    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.toString() !== draft.uri) {
      return;
    }
    const doc = editor.document;
    if (draft.endLine + 1 >= doc.lineCount) {
      return;
    }
    const draftRange = new vscode.Range(
      draft.startLine,
      0,
      draft.endLine,
      doc.lineAt(draft.endLine).text.length,
    );
    if (doc.getText(draftRange) !== draft.text) {
      return; // the text moved or changed: do not delete anything we are unsure about
    }
    await editor.edit(
      (edit) =>
        edit.delete(new vscode.Range(draft.startLine, 0, draft.endLine + 1, 0)),
      { undoStopBefore: false, undoStopAfter: true },
    );
  }

  private static listen(): void {
    if (this.listening) {
      return;
    }
    this.listening = true;
    // Any of these also removes the inline suggestion, so the preview must go too.
    vscode.workspace.onDidChangeTextDocument(() => this.clear());
    vscode.window.onDidChangeActiveTextEditor(() => this.clear());
    vscode.window.onDidChangeTextEditorSelection((e) => {
      if (e.textEditor === this.shownIn) {
        this.clear();
      }
    });
  }
}
