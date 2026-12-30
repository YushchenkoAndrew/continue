import { IDE } from "..";
import {
  findInWorkspace,
  isAbsolutePath,
  plainPath,
} from "../util/workspacePath";
import { findUriInDirs, getUriPathBasename } from "../util/uri";

export interface EditPath {
  /** relative to the workspace folder */
  path: string;
  /** the file, when it exists */
  uri?: string;
  /** an absolute path or one with "..", outside of every workspace folder */
  outside?: true;
}

/**
 * The file a model means: also with "./" in front, as an absolute path or as a file URI, as long
 * as it is inside the workspace. A path that fits no file, or files of several workspace folders,
 * is not guessed at.
 */
export async function resolveEditPath(
  given: string,
  ide: IDE,
): Promise<EditPath> {
  const { path, uri, outside } = await findInWorkspace(given, ide);
  if (!outside) return { path, uri };
  // "/src/a.ts" for "src/a.ts"
  const root = plainPath(given).replace(/^[\\/]+/, "");
  if (!uri && !isAbsolutePath(root) && isAbsolutePath(plainPath(given))) {
    const found = await findInWorkspace(root, ide);
    if (found.uri && !found.outside)
      return { path: found.path, uri: found.uri };
  }
  return { path, outside: true };
}

/** Files of the same name, for the message about a path that does not exist. */
export async function similarPaths(path: string, ide: IDE): Promise<string[]> {
  const name = path.split(/[\\/]/).pop();
  if (!name) return [];
  try {
    const dirs = await ide.getWorkspaceDirs();
    const found = await ide.getFileResults(`**/${name}`, 6);
    const paths = found
      .map((f) =>
        /^[a-z][\w+.-]*:\/\//i.test(f)
          ? findUriInDirs(f, dirs).relativePathOrBasename
          : f.replace(/^\.\//, ""),
      )
      .filter((f) => f && f !== path);
    return [...new Set(paths)].slice(0, 5);
  } catch {
    return [];
  }
}

export async function notFoundMessage(path: string, ide: IDE): Promise<string> {
  const similar = await similarPaths(path, ide);
  return `${path} does not exist.${
    similar.length
      ? ` ${getUriPathBasename(similar[0])} is at: ${similar.join(", ")}. Use that path.`
      : ""
  }`;
}
