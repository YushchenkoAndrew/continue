import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { IDE } from "../..";
import { ContinueError, ContinueErrorReason } from "../../util/errors";

/** Where a path really is: of a file that does not exist yet, from its nearest folder that does. */
export function realOf(file: string): string | undefined {
  let at = file;
  let rest = "";
  let links = 0;
  for (;;) {
    try {
      return path.join(fs.realpathSync(at), rest);
    } catch (e: any) {
      if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") return undefined;
      // a link to something that does not exist: writing to it would make that
      let target: string | undefined;
      try {
        target = fs.readlinkSync(at);
      } catch {
        // no link
      }
      if (target !== undefined) {
        if (++links > 40) return undefined;
        at = path.resolve(path.dirname(at), target);
        continue;
      }
      const up = path.dirname(at);
      if (up === at) return undefined;
      rest = path.join(path.basename(at), rest);
      at = up;
    }
  }
}

/**
 * The real place of a file that is in the workspace by its path but leads out of it over a link;
 * undefined when it stays inside, or when that cannot be told here (a remote file system).
 */
export async function leadsOutOfWorkspace(
  uri: string,
  ide: Pick<IDE, "getWorkspaceDirs">,
): Promise<string | undefined> {
  if (!/^file:/i.test(uri)) return undefined;
  try {
    const target = realOf(fileURLToPath(uri));
    if (!target) return undefined;
    for (const dir of await ide.getWorkspaceDirs()) {
      if (!/^file:/i.test(dir)) return undefined;
      let root: string | undefined;
      try {
        root = fs.realpathSync(fileURLToPath(dir));
      } catch {
        // said below
      }
      // the folder is not on this machine
      if (!root) return undefined;
      const rel = path.relative(root, target);
      if (!rel || (!/^\.\.(?:[\\/]|$)/.test(rel) && !path.isAbsolute(rel)))
        return undefined;
    }
    return target;
  } catch {
    return undefined;
  }
}

/** Edits stay in the workspace, also over a link in it. */
export async function refuseEditOutside(
  uri: string,
  shownPath: string,
  ide: Pick<IDE, "getWorkspaceDirs">,
): Promise<void> {
  const target = await leadsOutOfWorkspace(uri, ide);
  if (target)
    throw new ContinueError(
      ContinueErrorReason.PathResolutionFailed,
      `${shownPath} is a link to ${target}, outside of the workspace. Nothing was changed.`,
    );
}

/**
 * Skills, custom tools and workflows are changed through a draft that the user approves, not by an
 * edit: with edits that are accepted by themselves the agent could extend itself unseen.
 */
export function refuseCapabilityFiles(uri: string, given: string): void {
  let file: string | undefined;
  try {
    file = fileURLToPath(uri);
  } catch {
    // not on this disk
  }
  const names = [decodeURIComponent(uri), file && realOf(file)];
  const kind = names
    .map((n) =>
      /\/(?:\.continue\/(tools|skills|workflows)|\.claude\/(skills))\//.exec(
        (n ?? "").replace(/\\/g, "/"),
      ),
    )
    .find(Boolean);
  if (!kind) return;
  const what = (kind[1] ?? kind[2]).slice(0, -1);
  throw new ContinueError(
    ContinueErrorReason.FileIsSecurityConcern,
    `${given} belongs to a ${what}. Change it with draft_capability kind=${what} (update=true for an installed one), then change_capability; the user approves it there.`,
  );
}
