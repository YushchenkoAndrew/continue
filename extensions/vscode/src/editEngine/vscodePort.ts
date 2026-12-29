import { DocumentPort } from "core/edit/proposal/engine";
import { ResolvedChange } from "core/edit/proposal/proposal";
import {
  FileOperation,
  PreparedEdit,
  WorkspacePort,
} from "core/edit/proposal/transaction";
import * as vscode from "vscode";

/** A VS Code text document as the edit engine sees it. */
export class VsCodeDocumentPort implements DocumentPort {
  constructor(public readonly document: vscode.TextDocument) {}

  get uri(): string {
    return this.document.uri.toString();
  }

  text(): string {
    return this.document.getText();
  }

  version(): number {
    return this.document.version;
  }

  isWritable(): boolean {
    return (
      !this.document.isClosed &&
      vscode.workspace.fs.isWritableFileSystem(this.document.uri.scheme) !==
        false
    );
  }

  /**
   * All changes go into one WorkspaceEdit: atomic, and one undo step. Whole-file rewrites are
   * never used; only the changed ranges are sent to the editor.
   */
  async apply(changes: ResolvedChange[]): Promise<boolean> {
    const edit = new vscode.WorkspaceEdit();
    for (const c of changes) {
      edit.replace(
        this.document.uri,
        new vscode.Range(
          this.document.positionAt(c.start),
          this.document.positionAt(c.end),
        ),
        c.replacement,
      );
    }
    return vscode.workspace.applyEdit(edit);
  }
}

/**
 * Files with an inline diff waiting to be accepted or rejected. Set once at activation; a
 * transaction that edited under such a diff would be undone, or doubled, by the decision.
 */
let reviewPending: (uri: string) => boolean = () => false;

export function setReviewPendingCheck(check: (uri: string) => boolean) {
  reviewPending = check;
}

/** Whether the file has inline diff blocks that are not yet accepted or rejected. */
export function hasPendingReview(uri: string): boolean {
  return reviewPending(uri);
}

/** The workspace as the transaction sees it: open buffers win over what is on disk. */
/** Existing files an operation changes that the user has no unsaved changes in; new names count. */
export function withoutUnsavedChanges(operations: FileOperation[]): string[] {
  const unsaved = new Set(
    vscode.workspace.textDocuments
      .filter((d) => d.isDirty)
      .map((d) => d.uri.toString()),
  );
  return operations
    .filter((o) => o.type === "modify" || o.type === "rename")
    .filter((o) => !unsaved.has(vscode.Uri.parse(o.uri).toString()))
    .map((o) => (o.type === "rename" ? o.to : o.uri));
}

export class VsCodeWorkspacePort implements WorkspacePort {
  /** document version at the last `read`, to notice typing before `apply` */
  private readonly versions = new Map<string, number>();

  isBusy(uri: string): boolean {
    return reviewPending(uri);
  }

  changedSinceRead(uris: string[]): string | undefined {
    const open = new Map(
      vscode.workspace.textDocuments.map((d) => [d.uri.toString(), d.version]),
    );
    return uris.find((uri) => {
      const read = this.versions.get(uri);
      const now = open.get(vscode.Uri.parse(uri).toString());
      return read !== undefined && now !== undefined && now !== read;
    });
  }

  async read(uri: string) {
    const target = vscode.Uri.parse(uri);
    try {
      // a document of a deleted file lingers in memory, so existence is checked first
      await vscode.workspace.fs.stat(target);
    } catch {
      return undefined;
    }
    const document = await vscode.workspace.openTextDocument(target);
    await this.settle(document);
    this.versions.set(uri, document.version);
    return { text: document.getText(), dirty: document.isDirty };
  }

  /** False when the editor could not write the file, for instance over a newer one. */
  async save(uri: string): Promise<boolean> {
    const document = await vscode.workspace.openTextDocument(
      vscode.Uri.parse(uri),
    );
    return document.isDirty ? document.save() : true;
  }

  /**
   * A file rewritten on disk a moment ago may not be reloaded yet, and an edit made to the old
   * text could not be saved afterwards. Waits (at most a second) for the editor to catch up.
   * Unsaved documents and files that are not UTF-8 are left as they are.
   */
  private async settle(document: vscode.TextDocument): Promise<void> {
    if (document.uri.scheme !== "file") return;
    const lf = (text: string) => text.replace(/\r\n?/g, "\n");
    const utf8 = new TextDecoder("utf-8", { fatal: true });
    try {
      for (let tries = 0; tries < 20 && !document.isDirty; tries++) {
        const bytes = await vscode.workspace.fs.readFile(document.uri);
        if (lf(utf8.decode(bytes)) === lf(document.getText())) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } catch {
      // unreadable or another encoding: nothing to compare with
    }
  }

  isWritable(uri: string): boolean {
    return (
      vscode.workspace.fs.isWritableFileSystem(vscode.Uri.parse(uri).scheme) !==
      false
    );
  }

  async apply(edits: PreparedEdit[]): Promise<boolean> {
    const edit = new vscode.WorkspaceEdit();
    for (const e of edits) {
      const uri = vscode.Uri.parse(e.uri);
      if (e.type === "create") {
        edit.createFile(uri, { overwrite: false, ignoreIfExists: false });
        edit.insert(uri, new vscode.Position(0, 0), e.content);
      } else if (e.type === "delete") {
        edit.deleteFile(uri, { ignoreIfNotExists: false });
      } else if (e.type === "rename") {
        edit.renameFile(uri, vscode.Uri.parse(e.to), { overwrite: false });
      } else {
        const document = await vscode.workspace.openTextDocument(uri);
        for (const c of e.changes) {
          edit.replace(
            uri,
            new vscode.Range(
              document.positionAt(c.start),
              document.positionAt(c.end),
            ),
            c.replacement,
          );
        }
      }
    }
    return vscode.workspace.applyEdit(edit);
  }
}
