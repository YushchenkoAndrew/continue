import { createHash } from "node:crypto";
import { placeInWorkspace } from "../../util/workspacePath";
import {
  refuseCapabilityFiles,
  leadsOutOfWorkspace,
} from "../policies/realPath";

import { ToolImpl } from ".";
import { writeAsAi } from "./aiWrite";
import { throwIfFileIsSecurityConcern } from "../../indexing/ignore";
import {
  findUriInDirs,
  getCleanUriPath,
  getUriPathBasename,
} from "../../util/uri";
import type { IDE } from "../..";
import type { PlanDraft } from "../approval/registry";
import { BuiltInToolNames } from "../builtIn";
import { getStringArg } from "../parseArgs";
import { ContinueError, ContinueErrorReason } from "../../util/errors";

/** What `create_new_file` with these arguments writes. Nothing is written here. */
export async function planCreateFile(args: any, ide: IDE): Promise<PlanDraft> {
  const filepath = getStringArg(args, "filepath");
  const contents = getStringArg(args, "contents", true);
  const { uri, path, outside } = await placeInWorkspace(filepath, ide);
  const link = outside ? undefined : await leadsOutOfWorkspace(uri, ide);
  throwIfFileIsSecurityConcern(getCleanUriPath(uri));
  refuseCapabilityFiles(uri, filepath);
  // said before the user is asked: a new file never takes the place of another one
  if (await ide.fileExists(uri)) {
    throw new ContinueError(
      ContinueErrorReason.FileAlreadyExists,
      `File ${filepath} already exists. Use the edit tool to edit this file`,
    );
  }
  const dirs = await ide.getWorkspaceDirs();
  const folder =
    dirs.length > 1 && !outside ? findUriInDirs(uri, dirs).foundInDir : null;
  return {
    tool: BuiltInToolNames.CreateNewFile,
    kind: "create",
    title: "Create file",
    approve: "Create file",
    run: {
      by: "create",
      uri,
      sha: createHash("sha256").update(contents).digest("hex"),
    },
    shown: {
      // with several workspace folders, the one it goes to
      path:
        folder && !path.startsWith(`${getUriPathBasename(folder)}/`)
          ? `${getUriPathBasename(folder)}/${path}`
          : path,
      lines: contents ? contents.replace(/\r?\n$/, "").split("\n").length : 0,
      effects: ["Writes one new file. No file is replaced."],
      effectsKnown: true,
      notes: outside
        ? ["The file is outside of the workspace."]
        : link
          ? [
              `The folder is a link: the file would be ${link}, outside of the workspace.`,
            ]
          : [],
    },
  };
}

export const createNewFileImpl: ToolImpl = async (args, extras) => {
  const filepath = getStringArg(args, "filepath");
  const contents = getStringArg(args, "contents", true);

  const plan = extras.plan?.run;
  const resolvedFileUri =
    plan?.by === "create"
      ? plan.uri
      : (await placeInWorkspace(filepath, extras.ide)).uri;
  if (resolvedFileUri) {
    throwIfFileIsSecurityConcern(getCleanUriPath(resolvedFileUri));
    const exists = await extras.ide.fileExists(resolvedFileUri);
    if (exists) {
      throw new ContinueError(
        ContinueErrorReason.FileAlreadyExists,
        `File ${filepath} already exists. Use the edit tool to edit this file`,
      );
    }
    await writeAsAi(extras, resolvedFileUri, contents, {
      description: `Create ${getUriPathBasename(resolvedFileUri)}`,
    });
    await extras.ide.openFile(resolvedFileUri);
    if (extras.codeBaseIndexer) {
      void extras.codeBaseIndexer?.refreshCodebaseIndexFiles([resolvedFileUri]);
    }
    return [
      {
        name: getUriPathBasename(resolvedFileUri),
        description: getCleanUriPath(resolvedFileUri),
        content: "File created successfuly",
        uri: {
          type: "file",
          value: resolvedFileUri,
        },
      },
    ];
  } else {
    throw new ContinueError(
      ContinueErrorReason.PathResolutionFailed,
      "Failed to resolve path",
    );
  }
};
