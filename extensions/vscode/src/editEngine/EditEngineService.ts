import { IDE } from "core";
import {
  ApplyResult,
  applyProposal,
  revertEntry,
} from "core/edit/proposal/engine";
import {
  EditHistory,
  HistoryEntry,
  findRepeatSites,
} from "core/edit/proposal/history";
import {
  Planned,
  Where,
  enclosingSymbol,
  planInsert,
  planReplaceSymbol,
  relocateSymbol,
  symbolIdentity,
} from "core/edit/proposal/placement";
import {
  ChangeSpec,
  EditKind,
  EditProposal,
  createProposal,
} from "core/edit/proposal/proposal";
import {
  detectEol,
  detectIndent,
  fitBlockToIndent,
  leadingWhitespace,
} from "core/edit/proposal/text";
import {
  FileDiff,
  HunkPlan,
  newFileText,
  parseUnifiedDiff,
  planHunks,
} from "core/edit/proposal/unifiedDiff";
import {
  FileOperation,
  TransactionResult,
  applyTransaction,
} from "core/edit/proposal/transaction";
import { getTaskJournal } from "core/edit/journal";
import { recordTransaction } from "core/edit/journal/record";
import type { OperationRecord, TaskRef } from "core/edit/journal/types";
import {
  ChangeContext,
  currentChange,
  recordChange,
  workspaceUris,
} from "../taskHistory/context";
import { symbolIndex } from "core/tools/symbols/SymbolIndexService";
import type { SymbolIndex, SymbolNode } from "core/tools/symbols/types";
import * as vscode from "vscode";

import { PostApplyFile, afterApply, errorCounts } from "./postApply";
import {
  PREVIEW_SCHEME,
  PreviewContentProvider,
  confirmFiles,
  confirmWithDiff,
} from "./preview";
import { resolvePatchTarget } from "./targets";
import {
  VsCodeDocumentPort,
  VsCodeWorkspacePort,
  hasPendingReview,
  withoutUnsavedChanges,
} from "./vscodePort";

const CONTAINER_OR_CALLABLE = new Set([
  "function",
  "method",
  "constructor",
  "accessor",
  "class",
  "interface",
  "struct",
  "trait",
  "impl",
  "enum",
]);

/** The document as it was when the symbols offered in a picker were read. */
interface SymbolSnapshot {
  version: number;
  text: string;
  index: SymbolIndex;
}

function setting<T>(key: string, fallback: T): T {
  return vscode.workspace
    .getConfiguration("continue")
    .get<T>(`editEngine.${key}`, fallback);
}

/**
 * The editor-facing side of the edit engine: finds the target in the active editor, builds an
 * edit proposal with core/edit/proposal, previews it, applies it with a WorkspaceEdit, and keeps
 * the history. Every operation ends up in `run`, so they all share the same safety checks.
 */
export class EditEngineService implements vscode.Disposable {
  readonly history = new EditHistory();
  /** where each entry of `history` went in the task history, to mark it reverted there */
  private journalled = new Map<string, { task: TaskRef; op: string }>();
  private previews = new PreviewContentProvider();
  private disposables: vscode.Disposable[] = [];

  constructor(private readonly ide: IDE) {
    this.disposables.push(
      vscode.workspace.registerTextDocumentContentProvider(
        PREVIEW_SCHEME,
        this.previews,
      ),
      this.previews,
    );
  }

  dispose() {
    this.disposables.forEach((d) => d.dispose());
  }

  // ---- shared pipeline -------------------------------------------------------------------

  private async run(
    document: vscode.TextDocument,
    proposal: EditProposal,
    title: string,
    opts: { reveal?: boolean } = {},
  ): Promise<ApplyResult> {
    // editing under an unreviewed diff would mix the two, and rejecting it could lose this edit
    if (hasPendingReview(document.uri.toString())) {
      void vscode.window.showWarningMessage(
        `${title}: not applied. Accept or reject the pending diff in this file first.`,
      );
      return { status: "cancelled" };
    }
    const port = new VsCodeDocumentPort(document);
    const errorsBefore = errorCounts([document.uri]);
    const change = currentChange(title);
    const result = await applyProposal(port, proposal, {
      history: this.history,
      confirm: setting("preview", true)
        ? (preview) => confirmWithDiff(this.previews, document, title, preview)
        : undefined,
    });
    this.report(result, title);
    const record = this.recordProposal(change, proposal, result, title);
    if (result.status === "applied") {
      if (opts.reveal !== false) this.reveal(document, result);
      this.suggestRepeat(document, proposal);
      void this.followUp(
        [
          {
            uri: document.uri,
            created: false,
            changes: result.changes,
            entryId: result.entryId,
          },
        ],
        errorsBefore,
        () => {
          if (record) {
            getTaskJournal().amend(
              change.task.id,
              record,
              result.after,
              document.getText(),
            );
          }
        },
      );
    }
    return result;
  }

  /** Every outcome of a single-file change goes into the task history. */
  private recordProposal(
    change: ChangeContext,
    proposal: EditProposal,
    result: ApplyResult,
    title: string,
  ): string | undefined {
    if (result.status === "noop") return undefined;
    const base = { type: "modify" as const, uri: proposal.uri };
    if (result.status === "applied") {
      const id = recordChange(change, {
        ...base,
        description: title,
        status: "applied",
        before: result.before,
        after: result.after,
      });
      if (id)
        this.journalled.set(result.entryId, { task: change.task, op: id });
      return id;
    }
    recordChange(change, {
      ...base,
      description: title,
      status:
        result.status === "cancelled"
          ? "rejected"
          : result.status === "conflict"
            ? "conflicted"
            : "failed",
      note: result.status === "conflict" ? result.reason : undefined,
      // nothing was applied: keep what was proposed, for reading only
      hunks: proposal.changes.map((c) => ({
        line: 0,
        oldLine: 0,
        before: c.original.split("\n"),
        after: c.replacement.split("\n"),
        ctxBefore: [],
        ctxAfter: [],
      })),
    });
    return undefined;
  }

  private report(result: ApplyResult, title: string) {
    switch (result.status) {
      case "applied":
        if (result.reanchored) {
          vscode.window.setStatusBarMessage(
            `${title}: applied (the code had moved; found again unambiguously)`,
            5000,
          );
        } else if (!result.verified) {
          void vscode.window.showWarningMessage(
            `${title}: the document was edited while the change was applied. Check the result; Undo (Ctrl+Z) reverts it.`,
          );
        }
        return;
      case "cancelled":
        vscode.window.setStatusBarMessage(`${title}: cancelled`, 3000);
        return;
      case "noop":
        void vscode.window.showInformationMessage(
          result.why === "already-present"
            ? `${title}: that code is already there, nothing was changed.`
            : `${title}: it would not change anything.`,
        );
        return;
      case "conflict":
        void vscode.window.showWarningMessage(
          `${title}: not applied. ${CONFLICT_TEXT[result.reason]}${
            result.stage === "after-preview"
              ? " (It changed while the preview was open.)"
              : ""
          }`,
        );
        return;
      case "failed":
        void vscode.window.showErrorMessage(
          result.why === "read-only"
            ? `${title}: this file is read-only.`
            : `${title}: the editor refused the edit.`,
        );
    }
  }

  private reveal(
    document: vscode.TextDocument,
    result: Extract<ApplyResult, { status: "applied" }>,
  ) {
    const editor = vscode.window.visibleTextEditors.find(
      (e) => e.document === document,
    );
    if (!editor || result.changes.length === 0) return;
    // select what was written, in the text as it is now
    const first = result.changes[0];
    const last = result.changes[result.changes.length - 1];
    let shift = 0;
    for (const c of result.changes) {
      if (c === last) break;
      shift += c.replacement.length - (c.end - c.start);
    }
    const start = document.positionAt(first.start);
    const endOffset = last.start + shift + last.replacement.length;
    const end = document.positionAt(endOffset);
    editor.selection = new vscode.Selection(start, end);
    editor.revealRange(
      new vscode.Range(start, end),
      vscode.TextEditorRevealType.InCenterIfOutsideViewport,
    );
  }

  /** Diagnostics, formatting and imports for what was just written. */
  private followUp(
    files: PostApplyFile[],
    errorsBefore: Map<string, number>,
    formatted?: () => void,
  ) {
    return afterApply(files, errorsBefore, {
      formatted,
      organizeImports: setting("organizeImportsAfterApply", false),
      format: setting("formatAfterApply", false),
      diagnostics: setting("checkDiagnostics", true),
      revert: async (entryIds) => {
        for (const id of [...entryIds].reverse()) await this.revert(id);
      },
    });
  }

  private suggestRepeat(document: vscode.TextDocument, proposal: EditProposal) {
    const repeats = this.repeatSites(document, proposal);
    if (repeats > 0) {
      vscode.window.setStatusBarMessage(
        `Continue: the same change fits ${repeats} other place${repeats === 1 ? "" : "s"} — run "Continue: Apply Last Edit Elsewhere"`,
        8000,
      );
    }
  }

  private repeatSites(
    document: vscode.TextDocument,
    proposal: EditProposal,
  ): number {
    if (proposal.changes.length !== 1) return 0;
    const c = proposal.changes[0];
    if (c.original.trim().length < 6 || c.original === c.replacement) return 0;
    return findRepeatSites(document.getText(), c.original, 20).length;
  }

  // ---- operations ------------------------------------------------------------------------

  private activeEditor(): vscode.TextEditor | undefined {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showErrorMessage("Open a file in the editor first.");
    }
    return editor;
  }

  private prepare(editor: vscode.TextEditor) {
    const text = editor.document.getText();
    return { text, unit: detectIndent(text).unit, eol: detectEol(text) };
  }

  /** Insert at the cursor. Never deletes anything: a selection is left alone. */
  async insertAtCursor(code: string, target?: vscode.TextEditor) {
    const editor = target ?? this.activeEditor();
    if (!editor) return;
    const { document } = editor;
    const { text, unit } = this.prepare(editor);
    const pos = editor.selection.active;
    const indent = leadingWhitespace(document.lineAt(pos.line).text);
    const block = fitBlockToIndent(trimBlock(code), {
      targetIndent: indent,
      startsMidLine: true,
      docUnit: unit,
    });
    const at = document.offsetAt(pos);
    return this.run(
      document,
      createProposal(text, {
        uri: document.uri.toString(),
        version: document.version,
        kind: "insert-at-cursor",
        description: "Insert code at cursor",
        changes: [{ start: at, end: at, replacement: block }],
      }),
      "Insert at cursor",
    );
  }

  async replaceSelection(code: string) {
    const editor = this.activeEditor();
    if (!editor) return;
    const { document, selection } = editor;
    if (editor.selections.length > 1) {
      void vscode.window.showWarningMessage(
        "Replace Selection works with a single selection.",
      );
      return;
    }
    if (selection.isEmpty) {
      void vscode.window.showInformationMessage(
        "Nothing is selected. Select the code to replace, or use Insert at Cursor.",
      );
      return;
    }
    const { text, unit, eol } = this.prepare(editor);
    const start = document.offsetAt(selection.start);
    const end = document.offsetAt(selection.end);
    const startLine = document.lineAt(selection.start.line).text;
    const indent = leadingWhitespace(startLine);
    // when the selection starts inside or after the indentation, the indentation stays and is not repeated
    const midLine =
      selection.start.character >= indent.length &&
      selection.start.character > 0;
    let block = fitBlockToIndent(trimBlock(code), {
      targetIndent: indent,
      startsMidLine: midLine,
      docUnit: unit,
    });
    // a selection that ends with its line break keeps it
    if (text.slice(start, end).endsWith("\n") && !block.endsWith("\n"))
      block += eol;
    return this.run(
      document,
      createProposal(text, {
        uri: document.uri.toString(),
        version: document.version,
        kind: "replace-selection",
        description: "Replace selection",
        changes: [{ start, end, replacement: block }],
      }),
      "Replace selection",
    );
  }

  /** The symbol outline of `text`; undefined when no provider can produce it. */
  private async symbols(document: vscode.TextDocument, text: string) {
    try {
      const file = await symbolIndex.load(
        this.ide,
        document.uri.toString(),
        text,
      );
      return file.index.status === "unsupported" ? undefined : file.index;
    } catch {
      return undefined;
    }
  }

  /** Text, version and symbols that belong together (indexing takes a moment). */
  private async snapshot(
    document: vscode.TextDocument,
  ): Promise<SymbolSnapshot | undefined> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const version = document.version;
      const text = document.getText();
      const index = await this.symbols(document, text);
      if (!index) return undefined;
      if (document.version === version) return { version, text, index };
    }
    return undefined;
  }

  /** A picker was open: is the file it was about still the one in front of the user? */
  private stillActive(document: vscode.TextDocument): boolean {
    if (
      !document.isClosed &&
      vscode.window.activeTextEditor?.document === document
    ) {
      return true;
    }
    void vscode.window.showWarningMessage(
      "The active file changed while the list was open. Nothing was changed.",
    );
    return false;
  }

  /**
   * The snapshot to plan against after a picker: the same one if the document did not change,
   * otherwise a fresh one with the chosen symbol found again. Undefined (with a message) when the
   * symbol cannot be identified for certain.
   */
  private async current(
    document: vscode.TextDocument,
    then: SymbolSnapshot,
    chosen: SymbolNode | undefined,
    sameSource: boolean,
  ): Promise<{ now: SymbolSnapshot; node?: SymbolNode } | undefined> {
    if (document.version === then.version) return { now: then, node: chosen };
    const identity = chosen && symbolIdentity(then.text, then.index, chosen);
    const now = await this.snapshot(document);
    if (!now) {
      void vscode.window.showWarningMessage(
        "The file changed and its symbols could not be read again. Nothing was changed.",
      );
      return;
    }
    if (!identity) return { now };
    const found = relocateSymbol(identity, now.text, now.index, { sameSource });
    if (!found.ok) {
      void vscode.window.showWarningMessage(
        `Nothing was changed: ${found.reason}. Run the command again.`,
      );
      return;
    }
    return { now, node: found.node };
  }

  async smartInsert(code: string) {
    const editor = this.activeEditor();
    if (!editor) return;
    const { document } = editor;
    const taken = await this.snapshot(document);
    type Item = vscode.QuickPickItem & { where?: Where; node?: SymbolNode };
    const items: Item[] = [{ label: "$(cursor) At cursor" }];
    if (taken) {
      const line = editor.selection.active.line;
      const enclosing = (kinds: Set<string>) =>
        enclosingSymbol(taken.index, line, kinds);
      const target =
        enclosing(new Set(["function", "method", "constructor", "accessor"])) ??
        enclosing(CONTAINER_OR_CALLABLE);
      const container = enclosing(
        new Set(["class", "interface", "struct", "trait", "impl", "enum"]),
      );
      if (target) {
        const symbol = target.qualifiedName;
        items.push(
          {
            label: `$(arrow-up) Before ${symbol}`,
            where: { type: "before-symbol", symbol },
            node: target,
          },
          {
            label: `$(arrow-down) After ${symbol}`,
            where: { type: "after-symbol", symbol },
            node: target,
          },
        );
      }
      if (container) {
        items.push({
          label: `$(symbol-class) End of ${container.qualifiedName}`,
          where: { type: "class-end", symbol: container.qualifiedName },
          node: container,
        });
      }
      items.push({
        label: "$(references) With the imports",
        where: { type: "imports" },
      });
    }
    items.push({
      label: "$(arrow-down) End of file",
      where: { type: "file-end" },
    });

    const choice =
      items.length === 1
        ? items[0]
        : await vscode.window.showQuickPick(items, {
            placeHolder: "Insert where?",
          });
    if (!choice || !this.stillActive(document)) return;
    if (!choice.where) return this.insertAtCursor(code, editor);

    // without symbols only "end of file" was offered
    const then = taken ?? {
      version: document.version,
      text: document.getText(),
      index: { status: "unsupported", all: [], roots: [] } as any,
    };
    const at = await this.current(document, then, choice.node, false);
    if (!at) return;
    const where = (
      at.node ? { ...choice.where, node: at.node } : choice.where
    ) as Where;
    return this.runPlanned(document, at.now, where, code);
  }

  private async runPlanned(
    document: vscode.TextDocument,
    at: SymbolSnapshot,
    where: Where,
    code: string,
  ) {
    const planned: Planned = await planInsert(
      at.text,
      at.index,
      where,
      code,
      document.uri.toString(),
    );
    if (!planned.ok) {
      void vscode.window.showWarningMessage(planned.reason);
      return;
    }
    const kind: EditKind =
      where.type === "after-symbol"
        ? "insert-after-symbol"
        : "insert-before-symbol";
    // the proposal is made from the text the offsets were computed on, never a newer one
    return this.run(
      document,
      createProposal(at.text, {
        uri: document.uri.toString(),
        version: at.version,
        kind,
        description: `Insert ${planned.summary}`,
        changes: [planned.change],
      }),
      `Insert ${planned.summary}`,
    );
  }

  async replaceSymbolAtCursor(code: string) {
    const editor = this.activeEditor();
    if (!editor) return;
    const { document } = editor;
    const taken = await this.snapshot(document);
    if (!taken) {
      void vscode.window.showWarningMessage(
        "This language has no symbol information here. Select the code and use Replace Selection.",
      );
      return;
    }
    const line = editor.selection.active.line;
    const chain = taken.index.all
      .filter(
        (n) =>
          CONTAINER_OR_CALLABLE.has(n.kind) &&
          line >= n.range.startLine &&
          line <= n.range.endLine,
      )
      .sort(
        (a, b) =>
          b.range.startLine - a.range.startLine ||
          a.range.endLine - b.range.endLine,
      );
    if (chain.length === 0) {
      void vscode.window.showInformationMessage(
        "The cursor is not inside a function, method or class.",
      );
      return;
    }
    let target = chain[0];
    if (chain.length > 1) {
      const pick = await vscode.window.showQuickPick(
        chain.map((n) => ({
          label: n.qualifiedName,
          description: n.kind,
          node: n,
        })),
        { placeHolder: "Replace which declaration?" },
      );
      if (!pick) return;
      target = pick.node;
    }
    if (!this.stillActive(document)) return;
    const at = await this.current(document, taken, target, true);
    if (!at?.node) return;
    const planned = planReplaceSymbol(at.now.text, at.now.index, at.node, code);
    if (!planned.ok) {
      void vscode.window.showWarningMessage(planned.reason);
      return;
    }
    return this.run(
      document,
      createProposal(at.now.text, {
        uri: document.uri.toString(),
        version: at.now.version,
        kind: "replace-symbol",
        description: planned.summary,
        changes: [planned.change],
      }),
      `Replace ${target.qualifiedName}`,
    );
  }

  // ---- unified diffs ---------------------------------------------------------------------

  async applyDiff(
    diffText: string,
    fileHint?: string,
  ): Promise<TransactionResult | undefined> {
    let files: FileDiff[];
    try {
      files = parseUnifiedDiff(diffText);
    } catch (e: any) {
      void vscode.window.showWarningMessage(
        e?.message ?? "Not a unified diff.",
      );
      return;
    }

    interface Target {
      file: FileDiff;
      uri: vscode.Uri;
      /** text of the file the hunks were planned on; absent for a file to be created */
      base?: string;
      plans: HunkPlan[];
    }
    const targets: Target[] = [];
    const problems: string[] = [];
    for (const file of files) {
      const creating = file.oldPath === undefined;
      const resolved = await resolvePatchTarget(file.newPath ?? file.oldPath, {
        hint: fileHint,
        onlyFile: files.length === 1,
        creating,
      });
      if ("problem" in resolved) {
        problems.push(resolved.problem);
        continue;
      }
      const { uri } = resolved;
      if (creating) {
        targets.push({ file, uri, plans: [] });
        continue;
      }
      let base: string;
      try {
        base = (await vscode.workspace.openTextDocument(uri)).getText();
      } catch {
        problems.push(
          `${vscode.workspace.asRelativePath(uri)} could not be opened.`,
        );
        continue;
      }
      targets.push({
        file,
        uri,
        base,
        plans: file.newPath === undefined ? [] : planHunks(file, base),
      });
    }
    // one unusable target stops the whole diff: half a change set is worse than none
    if (problems.length > 0) {
      void vscode.window.showWarningMessage(
        `Nothing was applied. ${problems.join(" ")}`,
      );
      return;
    }

    // pick hunks (when there is more than one thing to choose from)
    const choices: (vscode.QuickPickItem & {
      target: Target;
      plan: HunkPlan;
    })[] = [];
    const skipped: string[] = [];
    for (const t of targets) {
      for (const p of t.plans) {
        const name = vscode.workspace.asRelativePath(t.uri);
        if (p.result.status === "ready") {
          const preview = t.file.hunks[p.index];
          choices.push({
            label: `${name}:${p.line}`,
            description: p.heading,
            detail: summarize(preview.old, preview.next),
            picked: true,
            target: t,
            plan: p,
          });
        } else {
          skipped.push(
            `${name} hunk ${p.index + 1}: ${HUNK_TEXT[p.result.status]}`,
          );
        }
      }
    }
    const wholeFiles = targets.filter(
      (t) => t.file.oldPath === undefined || t.file.newPath === undefined,
    );
    if (choices.length === 0 && wholeFiles.length === 0) {
      void vscode.window.showWarningMessage(
        skipped.length
          ? `Nothing could be applied. ${skipped.join("; ")}`
          : "The diff has no changes.",
      );
      return;
    }
    let chosen = choices;
    if (choices.length > 1 || skipped.length > 0) {
      if (choices.length > 0) {
        const picked = await vscode.window.showQuickPick(choices, {
          canPickMany: true,
          title: "Apply which changes?",
          placeHolder: skipped.length
            ? `Not applicable: ${skipped.join("; ")}`
            : "Select the hunks to apply",
        });
        if (!picked) return;
        chosen = picked;
      }
    }

    // one operation per file, applied together or not at all
    const operations: FileOperation[] = [];
    for (const t of targets) {
      const uri = t.uri.toString();
      if (t.file.oldPath === undefined) {
        operations.push({ type: "create", uri, content: newFileText(t.file) });
      } else if (t.file.newPath === undefined) {
        operations.push({
          type: "delete",
          uri,
          base: deletionBase(t.file, t.base!),
        });
      } else {
        const changes: ChangeSpec[] = chosen
          .filter((c) => c.target === t)
          .flatMap((c) =>
            c.plan.result.status === "ready" ? [c.plan.result.change] : [],
          );
        if (changes.length > 0) {
          operations.push({ type: "modify", uri, base: t.base!, changes });
        }
      }
    }
    if (operations.length === 0) return;
    const result = await this.applyOperations(operations, "Apply diff");
    if (result.status === "applied" && skipped.length) {
      void vscode.window.showWarningMessage(
        `Some hunks were not applied: ${skipped.join("; ")}`,
      );
    }
    return result;
  }

  /**
   * Apply changes to one or more files as one step: all are checked, shown, then applied with a
   * single WorkspaceEdit, and recorded only once the editor has made them. Creating or deleting
   * a file is always shown first, whatever the preview setting says.
   */
  async applyOperations(
    operations: FileOperation[],
    title: string,
    opts: { confirm?: boolean } = {},
  ): Promise<TransactionResult> {
    const uris = operations.map((o) => vscode.Uri.parse(o.uri));
    const errorsBefore = errorCounts(uris);
    const change = currentChange(title);
    const wholeFile = operations.some((o) => o.type !== "modify");
    const ask = opts.confirm ?? (setting("preview", true) || wholeFile);
    const port = new VsCodeWorkspacePort();
    // what the agent changed is saved, as a single accepted edit is: tests and commands read the
    // disk. Files with unsaved changes of the user's stay unsaved.
    const saveable = () =>
      change.toolCallId ? withoutUnsavedChanges(operations) : [];
    let toSave = saveable();
    const save = async () => {
      for (const uri of toSave) await port.save(uri);
    };
    const result = await applyTransaction(port, operations, {
      history: this.history,
      description: title,
      confirm: ask
        ? async (files) => {
            const answer = await confirmFiles(
              this.previews,
              title,
              files.map((f) => ({ ...f, uri: vscode.Uri.parse(f.uri) })),
              change.toolCallId,
            );
            toSave = saveable(); // the user may have typed while the preview was open
            return answer;
          }
        : undefined,
    });
    this.reportTransaction(result, title);
    let records: OperationRecord[] = [];
    try {
      records = recordTransaction(
        getTaskJournal(),
        change.task,
        workspaceUris(),
        operations,
        result,
        {
          description: title,
          toolCallId: change.toolCallId,
          tool: change.tool,
        },
      );
    } catch {
      console.warn("[edit engine] the task history could not be written");
    }
    if (result.status === "applied") {
      result.files.forEach((f, i) => {
        if (records[i]) {
          this.journalled.set(f.entryId, {
            task: change.task,
            op: records[i].id,
          });
        }
      });
      // a new file the user accepted should exist with its content, not as an empty file on disk
      for (const f of result.files) {
        if (f.type !== "create") continue;
        const document = await vscode.workspace.openTextDocument(
          vscode.Uri.parse(f.uri),
        );
        await document.save();
      }
      await save();
      void this.followUp(
        result.files
          .filter((f) => f.type === "create" || f.type === "modify")
          .map((f) => ({
            uri: vscode.Uri.parse(f.uri),
            created: f.type === "create",
            changes: f.changes,
            entryId: f.type === "modify" ? f.entryId : undefined,
          })),
        errorsBefore,
        () => {
          result.files.forEach((f, i) => {
            if (!records[i] || (f.type !== "modify" && f.type !== "create")) {
              return;
            }
            const now = vscode.workspace.textDocuments.find(
              (d) => d.uri.toString() === f.uri,
            );
            if (now) {
              getTaskJournal().amend(
                change.task.id,
                records[i].id,
                f.after,
                now.getText(),
              );
            }
          });
          void save(); // formatting and sorted imports, too
        },
      );
    }
    return result;
  }

  private reportTransaction(result: TransactionResult, title: string) {
    switch (result.status) {
      case "applied":
        vscode.window.setStatusBarMessage(
          `${title}: ${result.files.length} file${result.files.length === 1 ? "" : "s"} changed`,
          5000,
        );
        return;
      case "cancelled":
        vscode.window.setStatusBarMessage(`${title}: cancelled`, 3000);
        return;
      case "noop":
        void vscode.window.showInformationMessage(
          `${title}: nothing would change.`,
        );
        return;
      case "conflict":
        void vscode.window.showWarningMessage(
          `${title}: nothing was applied. ${vscode.workspace.asRelativePath(vscode.Uri.parse(result.uri))}: ${BLOCK_TEXT[result.reason]}${
            result.stage === "after-preview"
              ? " (It changed while the preview was open.)"
              : ""
          }`,
        );
        return;
      case "failed":
        void vscode.window.showErrorMessage(
          result.damaged.length === 0
            ? `${title}: the editor could not make all the changes, so none were kept.`
            : `${title}: the editor could not make all the changes and these files could not be put back; check them: ${result.damaged
                .map((u) =>
                  vscode.workspace.asRelativePath(vscode.Uri.parse(u)),
                )
                .join(", ")}`,
        );
    }
  }

  // ---- history, revert, repeat -----------------------------------------------------------

  async revert(entryId: string) {
    const entry = this.history.get(entryId);
    if (!entry) return;
    const document = await vscode.workspace.openTextDocument(
      vscode.Uri.parse(entry.uri),
    );
    const port = new VsCodeDocumentPort(document);
    const result = await revertEntry(port, entryId, {
      history: this.history,
      confirm: setting("preview", true)
        ? (p) => confirmWithDiff(this.previews, document, "Revert edit", p)
        : undefined,
    });
    if (result.status === "not-revertable") {
      void vscode.window.showWarningMessage(`Cannot revert: ${result.why}.`);
      return;
    }
    this.report(result, "Revert edit");
    const recorded = this.journalled.get(entryId);
    if (result.status === "applied" && recorded) {
      const journal = getTaskJournal();
      const by = recordChange(
        { task: recorded.task },
        {
          type: "modify",
          uri: entry.uri,
          status: "applied",
          description: "Revert edit",
          before: result.before,
          after: result.after,
          revertOf: recorded.op,
        },
      );
      if (by) {
        journal.markReverted(recorded.task.id, [{ opId: recorded.op, by }]);
      }
    }
  }

  async showHistory() {
    const entries = this.history.list();
    if (entries.length === 0) {
      void vscode.window.showInformationMessage(
        "No edits made through Continue yet in this window.",
      );
      return;
    }
    const pick = await vscode.window.showQuickPick(
      entries.map((e) => ({
        label: `${ICON[e.status]} ${e.description ?? e.kind}`,
        description: `${e.status}${e.note ? ` — ${e.note}` : ""}`,
        detail: `${vscode.workspace.asRelativePath(vscode.Uri.parse(e.uri))} · ${new Date(e.timestamp).toLocaleTimeString()} · ${e.changes.length} change${e.changes.length === 1 ? "" : "s"}`,
        entry: e,
      })),
      {
        title: "Continue edit history",
        placeHolder: "Select an edit to review or revert",
      },
    );
    if (!pick) return;
    const actions = ["Show Changes", "Go to Location"];
    if (pick.entry.status === "applied" && pick.entry.changes.length > 0)
      actions.unshift("Revert");
    const action = await vscode.window.showQuickPick(actions, {
      placeHolder: pick.entry.description ?? pick.entry.kind,
    });
    if (action === "Revert") await this.revert(pick.entry.id);
    else if (action === "Show Changes") await this.showEntry(pick.entry);
    else if (action === "Go to Location") {
      const doc = await vscode.workspace.openTextDocument(
        vscode.Uri.parse(pick.entry.uri),
      );
      const editor = await vscode.window.showTextDocument(doc);
      const line = Math.min(
        pick.entry.changes[0]?.line ?? 0,
        doc.lineCount - 1,
      );
      editor.selection = new vscode.Selection(line, 0, line, 0);
      editor.revealRange(
        new vscode.Range(line, 0, line, 0),
        vscode.TextEditorRevealType.InCenter,
      );
    }
  }

  private async showEntry(entry: HistoryEntry) {
    const sep = "\n// ----\n";
    const before = entry.changes.map((c) => c.before).join(sep);
    const after = entry.changes.map((c) => c.after).join(sep);
    const name = vscode.Uri.parse(entry.uri).path.split("/").pop() ?? "file";
    const l = this.previews.make("current", name, before);
    const r = this.previews.make("proposed", name, after);
    await vscode.commands.executeCommand(
      "vscode.diff",
      l,
      r,
      `Edit: ${entry.description ?? entry.kind}`,
    );
  }

  /** "Next edit", without a model: make the last edit again at the other places that match it. */
  async repeatLastEdit() {
    const editor = this.activeEditor();
    if (!editor) return;
    const { document } = editor;
    const last = this.history
      .list({ uri: document.uri.toString() })
      .find((e) => e.status === "applied" && e.changes.length === 1);
    if (!last) {
      void vscode.window.showInformationMessage(
        "No single-place edit to repeat in this file yet.",
      );
      return;
    }
    const { before, after } = last.changes[0];
    const text = document.getText();
    const sites = findRepeatSites(text, before, 50);
    if (sites.length === 0) {
      void vscode.window.showInformationMessage(
        "The text the last edit replaced does not occur anywhere else.",
      );
      return;
    }
    const picked = await vscode.window.showQuickPick(
      sites.map((offset) => {
        const line = document.positionAt(offset).line;
        return {
          label: `Line ${line + 1}`,
          description: document.lineAt(line).text.trim().slice(0, 100),
          offset,
          picked: true,
        };
      }),
      {
        canPickMany: true,
        title: `Apply "${last.description ?? "last edit"}" at these places?`,
      },
    );
    if (!picked || picked.length === 0) return;
    await this.run(
      document,
      createProposal(text, {
        uri: document.uri.toString(),
        version: document.version,
        kind: "multi",
        description: "Apply last edit elsewhere",
        changes: picked.map((p) => ({
          start: p.offset,
          end: p.offset + before.length,
          replacement: after,
        })),
      }),
      "Apply last edit elsewhere",
      { reveal: false },
    );
  }

  // ---- language-service helpers (imports) ------------------------------------------------

  /**
   * Fix "cannot find name" errors with the language service's own import fixes. A fix is applied
   * only when the language service offers exactly one import for that error; several candidates
   * (two modules export the name) are shown to the user instead of being guessed.
   */
  async fixMissingImports() {
    const editor = this.activeEditor();
    if (!editor) return;
    const { document } = editor;
    const errors = vscode.languages
      .getDiagnostics(document.uri)
      .filter((d) => d.severity === vscode.DiagnosticSeverity.Error);
    if (errors.length === 0) {
      void vscode.window.showInformationMessage("No errors in this file.");
      return;
    }
    type Fix = { label: string; action: vscode.CodeAction };
    const fixes: Fix[] = [];
    const ambiguous: string[] = [];
    const seen = new Set<string>();
    for (const d of errors) {
      const actions =
        (await vscode.commands.executeCommand<
          (vscode.CodeAction | vscode.Command)[]
        >(
          "vscode.executeCodeActionProvider",
          document.uri,
          d.range,
          vscode.CodeActionKind.QuickFix.value,
        )) ?? [];
      const imports = actions.filter(
        (a): a is vscode.CodeAction =>
          "title" in a &&
          "kind" in a &&
          /\bimport\b/i.test(a.title) &&
          !!(a as vscode.CodeAction).edit,
      );
      const distinct = [...new Map(imports.map((a) => [a.title, a])).values()];
      if (distinct.length === 1) {
        if (!seen.has(distinct[0].title)) {
          seen.add(distinct[0].title);
          fixes.push({ label: distinct[0].title, action: distinct[0] });
        }
      } else if (distinct.length > 1) {
        ambiguous.push(
          `${d.message.slice(0, 60)} (${distinct.length} candidates)`,
        );
      }
    }
    if (fixes.length === 0) {
      void vscode.window.showInformationMessage(
        ambiguous.length
          ? `No unambiguous import fix. Needs a choice: ${ambiguous.join("; ")}`
          : "The language service offers no import fix for these errors.",
      );
      return;
    }
    const picked = await vscode.window.showQuickPick(
      fixes.map((f) => ({ label: f.label, picked: true, fix: f })),
      {
        canPickMany: true,
        title: "Add these imports?",
        placeHolder: ambiguous.length
          ? `Skipped, several candidates: ${ambiguous.join("; ")}`
          : undefined,
      },
    );
    if (!picked) return;
    for (const p of picked) {
      if (p.fix.action.edit)
        await vscode.workspace.applyEdit(p.fix.action.edit);
    }
  }

  async organizeImports(removeUnused: boolean) {
    const editor = this.activeEditor();
    if (!editor) return;
    if (!removeUnused) {
      await vscode.commands.executeCommand("editor.action.organizeImports");
      return;
    }
    const actions =
      (await vscode.commands.executeCommand<
        (vscode.CodeAction | vscode.Command)[]
      >(
        "vscode.executeCodeActionProvider",
        editor.document.uri,
        new vscode.Range(0, 0, editor.document.lineCount, 0),
        "source.removeUnusedImports",
      )) ?? [];
    const action = actions.find(
      (a): a is vscode.CodeAction => "edit" in a && !!a.edit,
    );
    if (!action?.edit) {
      void vscode.window.showInformationMessage(
        "This language service cannot remove unused imports, or there are none.",
      );
      return;
    }
    await vscode.workspace.applyEdit(action.edit);
  }
}

// ---- helpers --------------------------------------------------------------------------------

const CONFLICT_TEXT = {
  "original-changed":
    "The code it was meant to change is no longer there as it was. Generate the change again from the current code.",
  "ambiguous-anchor":
    "That code now appears more than once, so the right place cannot be told. Select the place and use Replace Selection.",
  overlap: "Two of its changes would touch the same text.",
  "different-document": "It was prepared for another file.",
} as const;

const HUNK_TEXT = {
  "not-found": "the code it expects is not in the file",
  "already-applied": "already applied",
  ambiguous: "matches several places",
  overlap: "overlaps another hunk",
  ready: "ready",
} as const;

const ICON = {
  applied: "$(check)",
  rejected: "$(close)",
  reverted: "$(discard)",
  conflict: "$(warning)",
} as const;

const BLOCK_TEXT = {
  ...CONFLICT_TEXT,
  missing: "the file does not exist.",
  "already-exists": "the file already exists.",
  "unsaved-changes": "it has unsaved changes, which deleting would lose.",
  "read-only": "the file is read-only.",
  "listed-twice": "the change lists this file twice.",
  "review-pending":
    "it has a change waiting to be accepted or rejected. Decide that one first.",
} as const;

/**
 * The text a deletion expects. A diff that lists the removed lines must match the file; one that
 * only says "deleted" takes the file as it is (it is still shown before anything happens).
 */
function deletionBase(file: FileDiff, current: string): string {
  const expected = file.hunks.flatMap((h) => h.old).join("\n");
  const trim = (t: string) => t.replace(/\r\n/g, "\n").replace(/\n$/, "");
  return file.hunks.length === 0 || trim(current) === trim(expected)
    ? current
    : expected;
}

/** Code blocks from chat often come with blank lines around them; those are not part of the code. */
function trimBlock(code: string): string {
  return code.replace(/^(?:[ \t]*\r?\n)+/, "").replace(/\s+$/, "");
}

function summarize(oldLines: string[], newLines: string[]): string {
  const removed = oldLines.filter((l) => !newLines.includes(l)).length;
  const added = newLines.filter((l) => !oldLines.includes(l)).length;
  const first =
    newLines.find((l) => !oldLines.includes(l)) ??
    oldLines.find((l) => !newLines.includes(l)) ??
    "";
  return `+${added} −${removed}  ${first.trim().slice(0, 80)}`;
}

let instance: EditEngineService | undefined;
/** One engine per extension host; created on first use. */
export function getEditEngine(
  ide: IDE,
  context?: vscode.ExtensionContext,
): EditEngineService {
  if (!instance) {
    instance = new EditEngineService(ide);
    context?.subscriptions.push(instance);
  }
  return instance;
}
