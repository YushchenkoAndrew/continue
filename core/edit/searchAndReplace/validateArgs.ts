import { IDE } from "../..";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { notFoundMessage, resolveEditPath } from "../resolveEditPath";

export async function validateSearchAndReplaceFilepath(
  filepath: unknown,
  ide: IDE,
) {
  if (!filepath || typeof filepath !== "string") {
    throw new ContinueError(
      ContinueErrorReason.FindAndReplaceMissingFilepath,
      "filepath (string) is required",
    );
  }
  const { uri, path, outside } = await resolveEditPath(filepath, ide);
  if (!uri) {
    throw new ContinueError(
      ContinueErrorReason.FileNotFound,
      outside
        ? `${filepath} is outside of the workspace. Use a path relative to the workspace folder.`
        : `File ${await notFoundMessage(path, ide)}`,
    );
  }
  return uri;
}
