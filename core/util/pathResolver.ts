import { fileURLToPath } from "node:url";
import untildify from "untildify";
import { IDE } from "..";
import { leadsOutOfWorkspace } from "../tools/policies/realPath";
import {
  absoluteUri,
  findInWorkspace,
  isAbsolutePath,
  plainPath,
} from "./workspacePath";

export interface ResolvedPath {
  uri: string;
  displayPath: string;
  isAbsolute: boolean;
  isWithinWorkspace: boolean;
}

/**
 * The file or folder a reading tool was asked for. `isWithinWorkspace` decides whether the user is
 * asked: it is false for a path that leaves the workspace, whatever way it is written, and for one
 * that leads out of it over a link. Null for a relative path that does not exist.
 */
export async function resolveInputPath(
  ide: IDE,
  inputPath: string,
): Promise<ResolvedPath | null> {
  // "~/" and "~user/"
  const given = untildify(plainPath(inputPath));
  const { path, uri, outside } = await findInWorkspace(given, ide);
  if (isAbsolutePath(given)) {
    const at = uri ?? (await absoluteUri(given, ide));
    return {
      uri: at,
      displayPath: given.startsWith("file://") ? fileURLToPath(given) : given,
      isAbsolute: true,
      isWithinWorkspace:
        !outside && !!uri && !(await leadsOutOfWorkspace(uri, ide)),
    };
  }
  if (!uri) return null;
  return {
    uri,
    displayPath: path,
    isAbsolute: false,
    isWithinWorkspace: !outside && !(await leadsOutOfWorkspace(uri, ide)),
  };
}
