/** The task review screen's requests: listing, reading, diffs, revert and clearing. */
import { getTaskJournal } from "core/edit/journal";
import { operationSides, Sides, taskSides } from "core/edit/journal/diffView";
import { revertOperations } from "core/edit/journal/revert";
import type { ListFilter } from "core/edit/journal/store";
import type {
  Attempt,
  RevertReport,
  TaskDetail,
  TaskRef,
  TaskStatus,
  TaskSummary,
} from "core/edit/journal/types";
import { EditHistory } from "core/edit/proposal/history";
import { findInWorkspace } from "core/util/workspacePath";
import * as vscode from "vscode";

import {
  confirmFiles,
  PREVIEW_SCHEME,
  PreviewContentProvider,
} from "../editEngine/preview";
import { VsCodeWorkspacePort } from "../editEngine/vscodePort";
import type { VsCodeIde } from "../VsCodeIde";

import { workspaceUris } from "./context";

/** Read-only diff contents, kept apart from the previews of pending edits. */
const SCHEME = `${PREVIEW_SCHEME}-task`;
const REVERT_SCHEME = `${PREVIEW_SCHEME}-revert`;

/** Asks first; removes one task, or those of this workspace. Files are not touched. */
export async function clearTaskHistory(
  taskId?: string,
): Promise<{ removed: number }> {
  const journal = getTaskJournal();
  const answer = await vscode.window.showWarningMessage(
    taskId
      ? "Delete this task from the history? Its changes stay in your files, but can no longer be reverted from here."
      : "Delete the task history of this workspace? Changes stay in your files, but can no longer be reverted from here.",
    { modal: true },
    "Delete",
  );
  if (answer !== "Delete") return { removed: 0 };
  if (taskId) {
    journal.remove(taskId);
    return { removed: 1 };
  }
  return { removed: journal.clear(workspaceUris()) };
}

export class TaskHistoryHandlers {
  private readonly views = new PreviewContentProvider(SCHEME);
  private readonly confirmations = new PreviewContentProvider(REVERT_SCHEME);
  private reverting = false;

  constructor(
    private readonly ide: VsCodeIde,
    context: vscode.ExtensionContext,
  ) {
    context.subscriptions.push(
      vscode.workspace.registerTextDocumentContentProvider(SCHEME, this.views),
      vscode.workspace.registerTextDocumentContentProvider(
        REVERT_SCHEME,
        this.confirmations,
      ),
      this.views,
      this.confirmations,
    );
  }

  list(data: {
    allWorkspaces?: boolean;
    status?: TaskStatus;
    query?: string;
  }): TaskSummary[] {
    const filter: ListFilter = {
      status: data.status,
      query: data.query,
      workspaces: data.allWorkspaces ? undefined : workspaceUris(),
    };
    return getTaskJournal().list(filter);
  }

  get(data: { taskId: string }): TaskDetail | null {
    return getTaskJournal().get(data.taskId) ?? null;
  }

  private async read(uri: string): Promise<string | undefined> {
    return (await new VsCodeWorkspacePort().read(uri))?.text;
  }

  async openDiff(data: { taskId: string; opId?: string }) {
    const task = getTaskJournal().get(data.taskId);
    if (!task) return;
    let sides: Sides[];
    if (data.opId) {
      const op = task.ops.find((o) => o.id === data.opId);
      if (!op) return;
      sides = [operationSides(op, await this.read(op.toUri ?? op.uri))];
    } else {
      sides = await taskSides(task.ops, (uri) => this.read(uri));
    }
    if (sides.length === 0) {
      void vscode.window.showInformationMessage(
        "This task has no applied changes to compare.",
      );
      return;
    }
    const uris = sides.map((s) => {
      const name = s.path.split("/").pop() ?? "file";
      return {
        side: s,
        left: this.views.make("current", name, s.before),
        right: this.views.make("proposed", name, s.after),
      };
    });
    const title = (s: Sides) => (s.label ? `${s.path} (${s.label})` : s.path);
    if (uris.length === 1) {
      await vscode.commands.executeCommand(
        "vscode.diff",
        uris[0].left,
        uris[0].right,
        title(sides[0]),
        { preview: true },
      );
    } else {
      await vscode.commands.executeCommand(
        "vscode.changes",
        `Task: ${task.description.slice(0, 60)}`,
        uris.map((u) => [vscode.Uri.parse(u.side.uri), u.left, u.right]),
      );
    }
  }

  async openFile(data: { taskId: string; opId: string }) {
    const op = getTaskJournal()
      .get(data.taskId)
      ?.ops.find((o) => o.id === data.opId);
    if (!op) return;
    const uri = vscode.Uri.parse(op.toUri ?? op.uri);
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      const line = Math.min(op.hunks[0]?.line ?? 0, document.lineCount - 1);
      await vscode.window.showTextDocument(document, {
        selection: new vscode.Range(line, 0, line, 0),
      });
    } catch {
      void vscode.window.showWarningMessage(
        `${op.path} is no longer there (deleted, or renamed outside VS Code).`,
      );
    }
  }

  async revert(data: {
    taskId: string;
    opIds?: string[];
  }): Promise<RevertReport> {
    // two clicks must not plan two reverts of the same operations
    if (this.reverting) {
      return {
        status: "nothing",
        reverted: [],
        conflicts: [],
        damaged: [],
        message: "Another revert is waiting for your answer.",
      };
    }
    this.reverting = true;
    try {
      const port = new VsCodeWorkspacePort();
      const { plan, applied, ...report } = await revertOperations(
        {
          journal: getTaskJournal(),
          port,
          history: new EditHistory(),
          confirm: async (files, p) => {
            const left = p.conflicts.length;
            const title = left
              ? `Revert (${left} change${left === 1 ? "" : "s"} cannot be reverted and will stay)`
              : "Revert";
            const yes = await confirmFiles(
              this.confirmations,
              title,
              files.map((f) => ({ ...f, uri: vscode.Uri.parse(f.uri) })),
            );
            // typed into while the preview was open: that file is no longer ours to save
            p.clean = p.clean.filter(
              (uri) =>
                !vscode.workspace.textDocuments.some(
                  (d) => d.isDirty && d.uri.toString() === uri,
                ),
            );
            return yes;
          },
        },
        data.taskId,
        data.opIds,
      );
      if (applied?.status === "applied" && plan) {
        // files that had no unsaved work of yours are saved again
        const unsaved: string[] = [];
        for (const f of applied.files) {
          if (f.type !== "delete" && plan.clean.includes(f.uri)) {
            const target = f.to ?? f.uri;
            if (!(await port.save(target))) {
              unsaved.push(
                vscode.workspace.asRelativePath(vscode.Uri.parse(target)),
              );
            }
          }
        }
        if (unsaved.length) {
          report.message += ` Not saved to disk, resolve in the editor: ${unsaved.join(", ")}.`;
          void vscode.window.showWarningMessage(report.message);
        }
      }
      if (report.status === "partial" || report.status === "conflict") {
        void vscode.window.showWarningMessage(report.message);
      }
      return report;
    } finally {
      this.reverting = false;
    }
  }

  async clear(data: { taskId?: string }): Promise<{ removed: number }> {
    return clearTaskHistory(data.taskId);
  }

  async finish(data: {
    task: TaskRef;
    outcome: "completed" | "cancelled" | "failed";
    attempts: Attempt[];
  }) {
    const attempts = await Promise.all(
      data.attempts.map(async (a) => ({
        ...a,
        uris: (
          await Promise.all(
            a.files.map((f) =>
              findInWorkspace(f, this.ide).then(
                (r) => r.uri,
                () => undefined,
              ),
            ),
          )
        ).map((uri, i) => uri ?? a.files[i]),
      })),
    );
    getTaskJournal().finish(data.task, workspaceUris(), data.outcome, attempts);
  }
}
