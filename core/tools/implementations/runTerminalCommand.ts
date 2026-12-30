import os from "node:os";
import { ContinueError, ContinueErrorReason } from "../../util/errors";

import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ToolImpl } from ".";
import type { IDE } from "../..";
import { maskSecrets, shownFolder } from "../approval/plan";
import type { PlanDraft } from "../approval/registry";
import { gitFacts } from "../approval/gitFacts";
import { installFacts, type ProjectFolder } from "../approval/installFacts";
import { startedScripts, type StartedScript } from "../approval/packageScripts";
import { shellEffects } from "../approval/shellEffects";
import { shellSteps, withoutCd } from "../approval/shellWords";
import { BuiltInToolNames } from "../builtIn";
import { runShell } from "./runShell";
import { getBooleanArg, getStringArg } from "../parseArgs";
import { shellReadGuardMessage } from "./shellReadGuard";

/**
 * Resolves the working directory from workspace dirs.
 * Falls back to home directory or temp directory if no workspace is available.
 */
function resolveWorkingDirectory(workspaceDirs: string[]): string {
  // Handle file:// URIs (local workspaces)
  const fileWorkspaceDir = workspaceDirs.find((dir) =>
    dir.startsWith("file:/"),
  );
  if (fileWorkspaceDir) {
    try {
      return fileURLToPath(fileWorkspaceDir);
    } catch {
      // fileURLToPath can fail on malformed URIs or in some remote environments
      // Fall through to default handling
    }
  }

  // Handle other URI schemes (vscode-remote://wsl, vscode-remote://ssh-remote, etc.)
  const remoteWorkspaceDir = workspaceDirs.find(
    (dir) => dir.includes("://") && !dir.startsWith("file:/"),
  );
  if (remoteWorkspaceDir) {
    try {
      const url = new URL(remoteWorkspaceDir);
      return decodeURIComponent(url.pathname);
    } catch {
      // Fall through to other handlers
    }
  }

  // Default to user's home directory with fallbacks
  try {
    return process.env.HOME || process.env.USERPROFILE || process.cwd();
  } catch {
    // Final fallback if even process.cwd() fails - use system temp directory
    return os.tmpdir();
  }
}

// Only spawn processes locally when there is no remote workspace.
// With extensionKind: ["ui", "workspace"], the extension host almost always
// runs on the local machine. childProcess.spawn() executes on the extension
// host, so for any remote workspace it would run commands on the wrong machine
// (or fail with ENOENT when the local shell doesn't match the remote OS).
// All remote types delegate to ide.runCommand() which routes through VS Code's
// integrated terminal and executes in the correct remote environment.
const LOCAL_ONLY = ["", "local"];

/** What `run_terminal_command` with these arguments starts. Nothing is started here. */
export async function planShellCommand(
  args: any,
  ide: IDE,
): Promise<PlanDraft> {
  const command = getStringArg(args, "command");
  const steer = shellReadGuardMessage(command);
  if (steer) {
    throw new ContinueError(ContinueErrorReason.Unspecified, steer);
  }
  // Default to waiting for completion if not specified
  const waitForCompletion =
    getBooleanArg(args, "waitForCompletion", false) ?? true;
  const cwd = resolveWorkingDirectory(await ide.getWorkspaceDirs());
  const { text, masked } = maskSecrets(command);
  const notes = waitForCompletion
    ? []
    : ["It goes on running after the answer, until it ends by itself."];
  const base = {
    tool: BuiltInToolNames.RunTerminalCommand,
    run: { by: "shell" as const, command, cwd, waitForCompletion },
  };
  const shown = {
    command: text,
    ...(masked ? { masked } : {}),
    cwd: shownFolder(cwd, cwd),
    effectsKnown: false,
    notes,
  };

  let scripts: StartedScript[] = [];
  const all = shellSteps(command);
  // what a substitution puts into the command is not known
  if (all && !/\$\(|`|<</.test(command)) {
    const { steps, dir } = withoutCd(all);
    const local = LOCAL_ONLY.includes((await ide.getIdeInfo()).remoteName);
    const at = local && dir !== undefined ? resolve(cwd, dir) : undefined;

    const git = await gitFacts(steps, at);
    if (git)
      return {
        ...base,
        kind: "git",
        title: "Git operation",
        approve: "Approve & Run",
        shown: { ...shown, effects: git.effects, git: git.facts },
      };

    const install = await installFacts(steps, () => projectFolder(at));
    if (install) {
      return {
        ...base,
        kind: "install",
        title: install.facts.packages.length
          ? `Install ${install.facts.packages.length === 1 ? "dependency" : "dependencies"}`
          : "Install all dependencies",
        approve: "Approve & Install",
        shown: {
          ...shown,
          ...(install.scripts.length
            ? {
                scripts: install.scripts.map((x) => ({
                  name: x.name,
                  text: maskSecrets(x.text).text,
                })),
              }
            : {}),
          effects: install.effects,
          install: install.facts,
        },
      };
    }
    scripts = await startedScripts(
      steps,
      async () => (await projectFolder(at)).scripts,
    );
  }

  const { effects: direct, known } = shellEffects(command);
  // what a script says beyond doubt is as true as what the command says
  const effects = [
    ...new Set([
      ...direct,
      ...scripts.flatMap((s) => shellEffects(s.raw).effects),
    ]),
  ];
  return {
    ...base,
    kind: "shell",
    title: waitForCompletion
      ? "Execute command"
      : "Start command in the background",
    approve: waitForCompletion ? "Approve & Run" : "Approve & Start",
    shown: {
      ...shown,
      ...(scripts.length
        ? { scripts: scripts.map(({ raw: _, ...s }) => s) }
        : {}),
      effects: known ? ["Only prints something"] : effects,
      effectsKnown: known,
    },
  };
}

/** What an installation in this folder would change. */
async function projectFolder(dir: string | undefined): Promise<ProjectFolder> {
  if (!dir) return {};
  try {
    const names = new Set(await readdir(dir));
    if (!names.has("package.json")) return { names };
    const { scripts } = JSON.parse(
      await readFile(join(dir, "package.json"), "utf8"),
    );
    return { names, scripts };
  } catch {
    return {};
  }
}

export const runTerminalCommandImpl: ToolImpl = async (args, extras) => {
  // the approved plan, or for a call that nobody was asked about, one made now
  const { run } = extras.plan ?? (await planShellCommand(args, extras.ide));
  if (run.by !== "shell") throw new Error("There is nothing to run.");
  const { command, cwd, waitForCompletion } = run;

  const ideInfo = await extras.ide.getIdeInfo();
  const toolCallId = extras.toolCallId || "";

  if (LOCAL_ONLY.includes(ideInfo.remoteName))
    return runShell({ command, cwd, waitForCompletion }, extras, toolCallId);

  // For remote environments (SSH, WSL, Dev Container, Codespaces, etc.),
  // delegate to VS Code's integrated terminal which handles remote execution.
  // Note: output capture and waitForCompletion are not yet supported for remotes.
  await extras.ide.runCommand(command);
  return [
    {
      name: "Terminal",
      description: "Terminal command output",
      content:
        "Command executed in remote terminal. Output capture is not yet available for remote environments.",
      status: "Command executed",
    },
  ];
};
