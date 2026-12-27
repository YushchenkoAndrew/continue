import { ConfigHandler } from "core/config/ConfigHandler";
import {
  CommitStyle,
  stagedChanges,
  writeCommitMessage,
} from "core/git/commitMessage";
import { GitRepo, WorkspaceIde, listRepos } from "core/git/gitCore";
import * as path from "node:path";
import * as vscode from "vscode";

/** The commit input of VS Code's own Git view, for the repository at `root`. */
function commitInput(root: string): { value: string } | undefined {
  const git = vscode.extensions.getExtension("vscode.git");
  if (!git?.isActive) return undefined;
  const repositories: {
    rootUri: vscode.Uri;
    inputBox: { value: string };
  }[] = git.exports.getAPI(1).repositories;
  return repositories.find(
    (r) => path.resolve(r.rootUri.fsPath) === path.resolve(root),
  )?.inputBox;
}

async function chooseRepo(
  ide: WorkspaceIde,
  from?: vscode.Uri,
): Promise<GitRepo | undefined> {
  const { repos } = await listRepos(ide);
  if (from) {
    const match = repos.find(
      (r) => path.resolve(r.root) === path.resolve(from.fsPath),
    );
    if (match) return match;
  }
  if (repos.length < 2) return repos[0];
  const picked = await vscode.window.showQuickPick(
    repos.map((repo) => ({
      label: repo.name,
      description: repo.root,
      repo,
    })),
    { title: "Repository to write a commit message for" },
  );
  return picked?.repo;
}

/**
 * Writes a commit message for the staged changes into the Source Control input, where it can be
 * edited. It never commits.
 */
export async function generateCommitMessage(
  ide: WorkspaceIde,
  configHandler: ConfigHandler,
  sourceControl?: vscode.SourceControl,
): Promise<void> {
  try {
    const repo = await chooseRepo(ide, sourceControl?.rootUri);
    if (!repo) {
      void vscode.window.showWarningMessage("No Git repository is open.");
      return;
    }
    const changes = await stagedChanges(ide, repo.root);
    if (!changes) {
      void vscode.window.showInformationMessage(
        "Nothing is staged. Stage the changes the message should describe.",
      );
      return;
    }
    const { config } = await configHandler.loadConfig();
    const llm = config?.selectedModelByRole.chat;
    if (!llm) {
      void vscode.window.showWarningMessage("No chat model is selected.");
      return;
    }
    const style = await vscode.window.showQuickPick(
      [
        { label: "Short", description: "subject line", style: "short" },
        {
          label: "Detailed",
          description: "subject and what changed",
          style: "detailed",
        },
      ] satisfies (vscode.QuickPickItem & { style: CommitStyle })[],
      { title: `Commit message for ${repo.name} (${llm.title ?? llm.model})` },
    );
    if (!style) return;

    const message = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Writing a commit message from the staged changes",
        cancellable: true,
      },
      async (_progress, token) => {
        const controller = new AbortController();
        token.onCancellationRequested(() => controller.abort());
        try {
          const text = await writeCommitMessage(
            llm,
            changes,
            style.style,
            controller.signal,
          );
          return token.isCancellationRequested ? undefined : text;
        } catch (e) {
          if (token.isCancellationRequested) return undefined;
          throw e;
        }
      },
    );
    if (!message) return;

    const input = commitInput(repo.root);
    if (!input) {
      const doc = await vscode.workspace.openTextDocument({
        content: message,
        language: "plaintext",
      });
      await vscode.window.showTextDocument(doc);
    } else if (
      !input.value.trim() ||
      (await vscode.window.showWarningMessage(
        "Replace the text in the commit message box?",
        { modal: true, detail: message },
        "Replace",
      )) === "Replace"
    ) {
      input.value = message;
      await vscode.commands.executeCommand("workbench.view.scm");
    }
    const answer = await vscode.window.showInformationMessage(
      "Commit message ready. Nothing was committed.",
      "Copy",
    );
    if (answer === "Copy") {
      await vscode.env.clipboard.writeText(message);
    }
  } catch (e) {
    void vscode.window.showErrorMessage(
      `Could not write a commit message: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}
