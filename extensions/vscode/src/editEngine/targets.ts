/** Which file in the workspace a diff path means. Nothing is guessed. */
import * as vscode from "vscode";

export type Target = { uri: vscode.Uri } | { problem: string };

async function exists(uri: vscode.Uri) {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

export async function resolvePatchTarget(
  rel: string | undefined,
  opts: {
    /** the file the diff was shown for, as a URI or a workspace-relative path */
    hint?: string;
    /** the diff names this one file only */
    onlyFile: boolean;
    creating: boolean;
  },
): Promise<Target> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const path = rel?.replace(/\\/g, "/");
  if (path && (path.startsWith("/") || path.split("/").includes(".."))) {
    return { problem: `${path} points outside the workspace.` };
  }
  const hint = opts.hint?.includes("://")
    ? vscode.Uri.parse(opts.hint)
    : undefined;
  const hinted = (folder: vscode.WorkspaceFolder) =>
    hint?.toString().startsWith(`${folder.uri.toString()}/`);

  if (path) {
    const found: vscode.Uri[] = [];
    for (const folder of folders) {
      const uri = vscode.Uri.joinPath(folder.uri, path);
      if (await exists(uri)) found.push(uri);
    }
    if (found.length === 1) return { uri: found[0] };
    if (found.length > 1) {
      const folder = folders.find(hinted);
      const match = folder && vscode.Uri.joinPath(folder.uri, path);
      return match && found.some((u) => u.toString() === match.toString())
        ? { uri: match }
        : {
            problem: `${path} exists in more than one workspace folder.`,
          };
    }
    if (opts.creating) {
      const folder = folders.find(hinted) ?? folders[0];
      return folder
        ? { uri: vscode.Uri.joinPath(folder.uri, path) }
        : { problem: "No workspace folder is open." };
    }
    // the hint counts only when it is that very path (a file outside the workspace folders)
    if (hint && hint.path.endsWith(`/${path}`) && (await exists(hint))) {
      return { uri: hint };
    }
    return { problem: `Could not find ${path} in the workspace.` };
  }

  if (hint) return { uri: hint };
  const active = vscode.window.activeTextEditor?.document.uri;
  return opts.onlyFile && active
    ? { uri: active }
    : { problem: "The diff does not say which file it is for." };
}
