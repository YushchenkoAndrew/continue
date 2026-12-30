import { PreviewInfo } from "core/edit/proposal/engine";
import * as vscode from "vscode";

import { decisions } from "./decisions";

export const PREVIEW_SCHEME = "continue-edit-preview";

const MAX_PREVIEWS = 120;

/** Serves the two sides of a preview diff from memory; nothing is written to disk. */
export class PreviewContentProvider
  implements vscode.TextDocumentContentProvider, vscode.Disposable
{
  private contents = new Map<string, string>();
  private emitter = new vscode.EventEmitter<vscode.Uri>();
  onDidChange = this.emitter.event;
  private n = 0;
  private subscriptions: vscode.Disposable[] = [];

  /** `scheme`: the one this provider is registered for */
  constructor(readonly scheme: string = PREVIEW_SCHEME) {
    // A preview's text is dropped when its tab or document is closed, so that history views the
    // user keeps open stay readable and nothing is held once they are gone.
    const closed = vscode.workspace.onDidCloseTextDocument?.((d) => {
      if (d.uri.scheme === this.scheme) this.release(d.uri);
    });
    const tabs = vscode.window.tabGroups?.onDidChangeTabs?.((e) => {
      for (const tab of e.closed) {
        const input = tab.input;
        if (
          input instanceof vscode.TabInputTextDiff &&
          input.original.scheme === this.scheme
        ) {
          this.release(input.original, input.modified);
        }
      }
    });
    for (const s of [closed, tabs]) if (s) this.subscriptions.push(s);
  }

  /** How many preview texts are currently held. */
  get size() {
    return this.contents.size;
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? "";
  }

  /** A read-only document holding `text`, named like `fileName`. */
  make(
    side: "current" | "proposed",
    fileName: string,
    text: string,
  ): vscode.Uri {
    const uri = vscode.Uri.from({
      scheme: this.scheme,
      path: `/${side}/${fileName}`,
      query: String(++this.n),
    });
    this.contents.set(uri.toString(), text);
    // a bound in case a close event is missed: the oldest previews go first
    while (this.contents.size > MAX_PREVIEWS) {
      this.contents.delete(this.contents.keys().next().value as string);
    }
    return uri;
  }

  release(...uris: vscode.Uri[]) {
    for (const u of uris) this.contents.delete(u.toString());
  }

  dispose() {
    this.subscriptions.forEach((s) => s.dispose());
    this.contents.clear();
    this.emitter.dispose();
  }
}

function closeDiffTab(left: vscode.Uri, right: vscode.Uri) {
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const input = tab.input;
      if (
        input instanceof vscode.TabInputTextDiff &&
        input.original.toString() === left.toString() &&
        input.modified.toString() === right.toString()
      ) {
        void vscode.window.tabGroups.close(tab);
      }
    }
  }
}

/**
 * Show what an edit would do as a diff and ask. The real document is not touched. Dismissing the
 * notification or letting it time out counts as "no".
 */
export async function confirmWithDiff(
  provider: PreviewContentProvider,
  document: vscode.TextDocument,
  title: string,
  preview: PreviewInfo,
): Promise<boolean> {
  const name = document.uri.path.split("/").pop() ?? "file";
  const left = provider.make("current", name, preview.before);
  const right = provider.make("proposed", name, preview.after);
  try {
    await vscode.commands.executeCommand(
      "vscode.diff",
      left,
      right,
      `${title}: ${name}`,
      {
        preview: true,
        preserveFocus: true,
        viewColumn: vscode.ViewColumn.Beside,
      },
    );
    const note = preview.reanchored
      ? " (the code moved since it was proposed; it was found again unambiguously)"
      : "";
    const answer = await vscode.window.showInformationMessage(
      `${title}${note}`,
      "Apply",
      "Cancel",
    );
    return answer === "Apply";
  } finally {
    closeDiffTab(left, right);
    provider.release(left, right);
  }
}

export interface FileChangePreview {
  uri: vscode.Uri;
  type: "modify" | "create" | "delete" | "rename";
  /** destination of a rename */
  to?: string;
  before: string;
  after: string;
}

/**
 * Closes the diff opened under this title, and nothing else. A multi-file diff's tab gets a file
 * count appended to its title ("title (3 files)", translated), so a suffix in brackets counts too.
 */
async function closeTabsLabelled(label: string) {
  const tabs = vscode.window.tabGroups.all
    .flatMap((g) => g.tabs)
    .filter(
      (t) =>
        !t.isDirty && (t.label === label || t.label.startsWith(`${label} (`)),
    );
  if (tabs.length > 0) await vscode.window.tabGroups.close(tabs);
}

let previewCount = 0;

/**
 * Show every file an operation would modify, create or delete, and ask. Nothing is written
 * anywhere before the answer; dismissing the question counts as "no". A change of the agent
 * (`toolCallId`) is decided in the chat, where its card is.
 */
export async function confirmFiles(
  provider: PreviewContentProvider,
  title: string,
  files: FileChangePreview[],
  toolCallId?: string,
): Promise<boolean> {
  const sides = files.map((f) => {
    const name = f.uri.path.split("/").pop() ?? "file";
    return {
      file: f,
      name,
      left: provider.make("current", name, f.before),
      right: provider.make("proposed", name, f.after),
    };
  });
  const label =
    sides.length === 1
      ? `${title}: ${sides[0].name}${note(sides[0].file)}`
      : `${title}: ${sides.length} files (#${++previewCount})`;
  const show = async () => {
    if (sides.length === 1) {
      await vscode.commands.executeCommand(
        "vscode.diff",
        sides[0].left,
        sides[0].right,
        label,
        {
          preview: true,
          preserveFocus: true,
          viewColumn: vscode.ViewColumn.Beside,
        },
      );
    } else {
      await vscode.commands.executeCommand(
        "vscode.changes",
        label,
        sides.map((s) => [s.file.uri, s.left, s.right]),
      );
    }
  };
  try {
    await show();
    const count = (type: FileChangePreview["type"]) =>
      files.filter((f) => f.type === type).length;
    const detail = [
      count("modify") && `${count("modify")} changed`,
      count("create") && `${count("create")} new`,
      count("delete") && `${count("delete")} deleted`,
      count("rename") && `${count("rename")} renamed`,
    ]
      .filter(Boolean)
      .join(", ");
    const what = `${title}: ${
      sides.length === 1
        ? `${sides[0].name}${note(sides[0].file)}`
        : `${sides.length} files (${detail})`
    }`;
    const chat = toolCallId
      ? await decisions.ask(toolCallId, () => void show())
      : undefined;
    if (chat) {
      try {
        return await askedInChat(what, chat.answer);
      } finally {
        chat.done();
      }
    }
    const answer = await vscode.window.showInformationMessage(
      what,
      "Apply",
      "Cancel",
    );
    return answer === "Apply";
  } finally {
    await closeTabsLabelled(label);
    for (const s of sides) provider.release(s.left, s.right);
  }
}

/** Says where the question is, and goes away by itself with the answer. Its button is a "no". */
function askedInChat(what: string, answer: Promise<boolean>): Promise<boolean> {
  return Promise.resolve(
    vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `${what}. Accept or reject it in the chat.`,
        cancellable: true,
      },
      (_progress, token) =>
        Promise.race([
          answer,
          new Promise<boolean>((resolve) =>
            token.onCancellationRequested(() => resolve(false)),
          ),
        ]),
    ),
  );
}

function note(file: FileChangePreview): string {
  switch (file.type) {
    case "modify":
      return "";
    case "create":
      return " (new file)";
    case "delete":
      return " (delete file)";
    case "rename":
      return ` (rename to ${decodeURIComponent(file.to?.split("/").pop() ?? "")})`;
  }
}
