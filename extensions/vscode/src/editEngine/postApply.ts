/**
 * What happens after files were written, for every way of writing them: formatting of the
 * changed places, organizing imports, and a report of new errors. All of it works on the URIs
 * that were edited, never on whichever editor happens to be active, and none of it calls a model.
 */
import { ResolvedChange } from "core/edit/proposal/proposal";
import * as vscode from "vscode";

export interface PostApplyFile {
  uri: vscode.Uri;
  created: boolean;
  /** what was written, as offsets into the text before the edit */
  changes: ResolvedChange[];
  /** history entry that can revert this file's change */
  entryId?: string;
}

export interface PostApplyOptions {
  /** called once formatting and import sorting have had their say */
  formatted?: () => void;
  format: boolean;
  organizeImports: boolean;
  diagnostics: boolean;
  revert: (entryIds: string[]) => Promise<void>;
  /** how long language servers get to catch up before errors are counted */
  settleMs?: number;
}

export function errorCounts(uris: vscode.Uri[]): Map<string, number> {
  return new Map(
    uris.map((uri) => [
      uri.toString(),
      vscode.languages
        .getDiagnostics(uri)
        .filter((d) => d.severity === vscode.DiagnosticSeverity.Error).length,
    ]),
  );
}

async function applyTextEdits(uri: vscode.Uri, edits?: vscode.TextEdit[]) {
  if (!edits?.length) return;
  const edit = new vscode.WorkspaceEdit();
  edit.set(uri, edits);
  await vscode.workspace.applyEdit(edit);
}

/** Only the written places, from the last to the first so that the earlier offsets stay true. */
async function format(file: PostApplyFile) {
  const document = await vscode.workspace.openTextDocument(file.uri);
  const editor = vscode.window.visibleTextEditors.find(
    (e) => e.document === document,
  );
  const options = {
    tabSize: Number(editor?.options.tabSize ?? 4),
    insertSpaces: editor?.options.insertSpaces ?? true,
  };
  if (file.created) {
    await applyTextEdits(
      file.uri,
      await vscode.commands.executeCommand<vscode.TextEdit[]>(
        "vscode.executeFormatDocumentProvider",
        file.uri,
        options,
      ),
    );
    return;
  }
  let shift = 0;
  const written = [...file.changes]
    .sort((a, b) => a.start - b.start)
    .map((c) => {
      const start = c.start + shift;
      shift += c.replacement.length - (c.end - c.start);
      return { start, end: start + c.replacement.length };
    });
  for (const { start, end } of written.reverse()) {
    await applyTextEdits(
      file.uri,
      await vscode.commands.executeCommand<vscode.TextEdit[]>(
        "vscode.executeFormatRangeProvider",
        file.uri,
        new vscode.Range(document.positionAt(start), document.positionAt(end)),
        options,
      ),
    );
  }
}

async function organizeImports(uri: vscode.Uri) {
  const document = await vscode.workspace.openTextDocument(uri);
  const actions =
    (await vscode.commands.executeCommand<
      (vscode.CodeAction | vscode.Command)[]
    >(
      "vscode.executeCodeActionProvider",
      uri,
      new vscode.Range(0, 0, document.lineCount, 0),
      "source.organizeImports",
      // resolve the edits of up to this many actions
      5,
    )) ?? [];
  const action = actions.find(
    (a): a is vscode.CodeAction => "kind" in a || "edit" in a,
  );
  if (!action) return;
  if (action.edit) await vscode.workspace.applyEdit(action.edit);
  if (action.command) {
    await vscode.commands.executeCommand(
      action.command.command,
      ...(action.command.arguments ?? []),
    );
  }
}

export async function afterApply(
  files: PostApplyFile[],
  errorsBefore: Map<string, number>,
  options: PostApplyOptions,
) {
  if (files.length === 0) return;
  try {
    for (const file of files) {
      // formatting first: it needs the offsets, which organizing imports would move
      if (options.format) await format(file);
      if (options.organizeImports) await organizeImports(file.uri);
    }
    options.formatted?.();
    if (!options.diagnostics) return;
    await new Promise((r) => setTimeout(r, options.settleMs ?? 1500));
    const now = errorCounts(files.map((f) => f.uri));
    const broken = files.filter(
      (f) =>
        now.get(f.uri.toString())! > (errorsBefore.get(f.uri.toString()) ?? 0),
    );
    if (broken.length === 0) return;
    const added = broken.reduce(
      (n, f) =>
        n +
        now.get(f.uri.toString())! -
        (errorsBefore.get(f.uri.toString()) ?? 0),
      0,
    );
    const revertable = files.flatMap((f) => (f.entryId ? [f.entryId] : []));
    const pick = await vscode.window.showWarningMessage(
      `This edit introduced ${added} new error${added === 1 ? "" : "s"} in ${broken
        .map((f) => vscode.workspace.asRelativePath(f.uri))
        .join(", ")}.`,
      "Show Problems",
      ...(revertable.length ? ["Revert Edit"] : []),
    );
    if (pick === "Show Problems") {
      void vscode.commands.executeCommand("workbench.actions.view.problems");
    } else if (pick === "Revert Edit") {
      await options.revert(revertable);
    }
  } catch (e) {
    console.warn("[edit engine] follow-up failed", e);
  }
}
