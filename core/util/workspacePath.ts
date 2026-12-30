import type { IDE } from "..";
import { ContinueError, ContinueErrorReason } from "./errors";
import { getUriPathBasename, joinPathsToUri } from "./uri";

/**
 * Which file a path means that a model, a patch or a tool call names. Every tool that reads or
 * writes a file by its path asks here, so that they cannot disagree, and so that none of them:
 * - leaves the workspace without saying so ("../other", an absolute path),
 * - takes the first of several workspace folders that all have such a file.
 *
 * Only the text of the path and `ide.fileExists` are looked at, for this runs in the chat too.
 * Links on the disk are followed in core (see policies/realPath).
 */

type Files = Pick<IDE, "getWorkspaceDirs" | "fileExists">;

interface Lexical {
  /** Relative to the workspace folder, or absolute when it is outside of all of them. */
  path: string;
  outside: boolean;
  /** Where it can be. One for an absolute path, one per workspace folder for a relative one. */
  uris: string[];
}

export interface Found {
  path: string;
  /** The file, when there is one. */
  uri?: string;
  outside: boolean;
}

const decoded = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s; // "100%.ts"
  }
};
const isDrive = (s: string) => /^[a-z]:$/i.test(s);
const sameSegment = (a: string, b: string) =>
  a === b || (isDrive(a) && isDrive(b) && a.toLowerCase() === b.toLowerCase());

/** The parts of a path, without "." and with ".." taken back; undefined when that goes above it. */
function segmentsOf(path: string): string[] | undefined {
  const out: string[] = [];
  for (const s of path.split(/[\\/]+/)) {
    if (!s || s === ".") continue;
    if (s !== "..") out.push(s);
    else if (out.pop() === undefined) return undefined;
  }
  return out;
}
/** Decoded, so that it does not matter how the editor, Node and a model escape the same name. */
function partsOfUri(uri: string): { authority: string; parts: string[] } {
  const [, authority, path] = /^([a-z][\w+.-]*:\/\/[^/]*)(.*)$/i.exec(uri) ?? [
    "",
    "",
    uri,
  ];
  return {
    authority,
    parts: segmentsOf(path.split("/").map(decoded).join("/")) ?? [],
  };
}

const LOOKS_ABSOLUTE = /^(?:[a-z][\w+.-]+:\/\/|[\\/]|[a-zA-Z]:[\\/])/;

export function isAbsolutePath(path: string): boolean {
  return LOOKS_ABSOLUTE.test(path);
}

/** Quotes around it and "./" in front do not belong to a path. */
export const plainPath = (given: string) =>
  given
    .trim()
    .replace(/^(["'`])(.*)\1$/, "$2")
    .replace(/^(?:\.[\\/]+)+(?=[^\\/])/, "");

function locate(given: string, dirs: string[]): Lexical {
  const path = plainPath(given);
  if (isAbsolutePath(path)) {
    const isUri = /^[a-z][\w+.-]+:\/\//i.test(path);
    const own = isUri
      ? partsOfUri(path)
      : { authority: "", parts: segmentsOf(path) ?? [] };
    // the innermost folder, when one is inside of another
    const inside = dirs
      .map((dir) => ({ dir, ...partsOfUri(dir) }))
      .filter(
        (d) =>
          (!own.authority || own.authority === d.authority) &&
          (isUri || /^file:/i.test(d.authority) || path.startsWith("/")) &&
          d.parts.length <= own.parts.length &&
          d.parts.every((s, i) => sameSegment(s, own.parts[i])),
      )
      .sort((a, b) => b.parts.length - a.parts.length)[0];
    if (inside) {
      const rest = own.parts.slice(inside.parts.length);
      return {
        path: rest.join("/") || ".",
        outside: false,
        uris: [rest.length ? joinPathsToUri(inside.dir, ...rest) : inside.dir],
      };
    }
    const absolute = /^[a-zA-Z]:/.test(own.parts[0] ?? "")
      ? own.parts.join("/")
      : `/${own.parts.join("/")}`;
    return {
      path: isUri && !/^file:/i.test(own.authority) ? path : absolute,
      outside: true,
      uris: [
        isUri && !/^file:/i.test(own.authority)
          ? path
          : joinPathsToUri("file:///", ...own.parts),
      ],
    };
  }
  const parts = segmentsOf(path);
  if (parts)
    return {
      path: parts.join("/") || ".",
      outside: false,
      uris: dirs.map((d) => (parts.length ? joinPathsToUri(d, ...parts) : d)),
    };
  // above the workspace folder: from the first one, and perhaps into another one
  if (!dirs.length) return { path, outside: true, uris: [] };
  const { authority, parts: base } = partsOfUri(dirs[0]);
  const absolute = segmentsOf([...base, ...path.split(/[\\/]+/)].join("/"));
  if (!absolute) return { path, outside: true, uris: [] };
  return locate(
    `${authority}/${absolute.map(encodeURIComponent).join("/")}`,
    dirs,
  );
}

/** "api/src/a.ts" for src/a.ts in the workspace folder "api". */
function inNamedFolder(path: string, dirs: string[]): string | undefined {
  if (dirs.length < 2) return undefined;
  const [first, ...rest] = path.split("/");
  const named = dirs.filter((d) => getUriPathBasename(d) === first);
  return named.length === 1 && rest.length
    ? joinPathsToUri(named[0], ...rest)
    : undefined;
}

const shownUri = (uri: string) =>
  /^file:/i.test(uri) ? `/${partsOfUri(uri).parts.join("/")}` : uri;

/**
 * The existing file or folder a path means. An error when several workspace folders have it: which
 * one is meant decides what is read or changed.
 */
export async function findInWorkspace(
  given: string,
  ide: Files,
  workspaceDirs?: string[],
): Promise<Found> {
  const dirs = workspaceDirs ?? (await ide.getWorkspaceDirs());
  const at = locate(given, dirs);
  const existing = await Promise.all(
    at.uris.map(async (u) => ((await ide.fileExists(u)) ? u : undefined)),
  );
  let found = [...new Set(existing.filter((u): u is string => !!u))];
  if (!found.length && !at.outside) {
    const named = inNamedFolder(at.path, dirs);
    if (named && (await ide.fileExists(named))) found = [named];
  }
  // "." is the first folder, as before; a list of files is asked for, not one file
  if (found.length > 1 && at.path !== ".")
    throw new ContinueError(
      ContinueErrorReason.AmbiguousPath,
      `${at.path} is in ${found.length} workspace folders: ${found.map(shownUri).join(", ")}. Use one of these full paths.`,
    );
  return { path: at.path, outside: at.outside, uri: found[0] };
}

/**
 * Where a new file goes. With several workspace folders into the one that has the folder of the
 * file, as deep as it exists; an error when that does not decide it.
 */
export async function placeInWorkspace(
  given: string,
  ide: Files,
): Promise<Required<Found>> {
  const dirs = await ide.getWorkspaceDirs();
  if (!dirs.length)
    throw new ContinueError(
      ContinueErrorReason.PathResolutionFailed,
      "No workspace folder is open.",
    );
  const { path, outside, uris } = locate(given, dirs);
  if (!uris.length || path === "." || /[\\/]$/.test(given.trim()))
    throw new ContinueError(
      ContinueErrorReason.PathResolutionFailed,
      `${given} is not the path of a file.`,
    );
  if (uris.length === 1) return { path, outside, uri: uris[0] };
  const named = inNamedFolder(path, dirs);
  if (named) return { path, outside, uri: named };
  const parents = path.split("/").slice(0, -1);
  for (let n = parents.length; n > 0; n--) {
    const have = [];
    for (const d of dirs)
      if (await ide.fileExists(joinPathsToUri(d, ...parents.slice(0, n))))
        have.push(d);
    if (have.length === 1)
      return { path, outside, uri: joinPathsToUri(have[0], path) };
    if (have.length > 1) break;
  }
  throw new ContinueError(
    ContinueErrorReason.AmbiguousPath,
    `There are ${dirs.length} workspace folders, and ${path} can belong to more than one of them. Use the full path: ${uris.map(shownUri).join(" or ")}.`,
  );
}

/** The URI of an absolute path, whether there is such a file or not. */
export async function absoluteUri(given: string, ide: Files): Promise<string> {
  return locate(given, await ide.getWorkspaceDirs()).uris[0];
}
