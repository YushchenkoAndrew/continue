import * as fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { IDE } from "../..";
import { ContinueError, ContinueErrorReason } from "../../util/errors";

/** Above this the editor side hands out no text (VsCodeIde.readFile), so nothing is edited there. */
const EDITOR_BYTES = 1_000_000;
/** Above this a file is not read by the tools at all. */
const MAX_BYTES = 20_000_000;

const size = (n: number) =>
  n < 1_000_000 ? `${Math.ceil(n / 1000)} KB` : `${(n / 1e6).toFixed(1)} MB`;

function isUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** What the disk says about a file; undefined for one that is not on this machine. */
async function onDisk(uri: string) {
  if (!/^file:/i.test(uri)) return undefined;
  try {
    const file = fileURLToPath(uri);
    const stat = await fs.stat(file);
    return stat.isFile() || stat.isDirectory()
      ? { file, bytes: stat.size, isDirectory: stat.isDirectory() }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The text of a file for a tool. The editor answers a file it cannot read, or finds too large, with
 * an empty text. That is not passed on: a file that was not read is an error, not an empty file.
 */
export async function readText(
  ide: Pick<IDE, "readFile">,
  uri: string,
  shownPath: string,
): Promise<string> {
  const text = await ide.readFile(uri);
  if (text === "") {
    const disk = await onDisk(uri);
    if (!disk || (!disk.isDirectory && disk.bytes === 0)) return text;
    if (disk.isDirectory)
      throw new ContinueError(
        ContinueErrorReason.FileNotFound,
        `${shownPath} is a folder. Use ls to see what is in it.`,
      );
    if (disk.bytes > MAX_BYTES)
      throw new ContinueError(
        ContinueErrorReason.FileTooLarge,
        `${shownPath} has ${size(disk.bytes)}, which is too large to read. Search in it with grep_search.`,
      );
    let bytes: Buffer;
    try {
      bytes = await fs.readFile(disk.file);
    } catch (e: any) {
      throw new ContinueError(
        ContinueErrorReason.Unspecified,
        `${shownPath} exists but could not be read (${e?.code ?? "unknown error"}).`,
      );
    }
    // it could have been read: the editor has it open with nothing in it
    if (bytes.length <= EDITOR_BYTES) return text;
    return checked(new TextDecoder().decode(bytes), shownPath, bytes.length);
  }
  return checked(text, shownPath);
}

function checked(text: string, shownPath: string, bytes?: number): string {
  if (text.slice(0, 8000).includes("\0"))
    throw new ContinueError(
      ContinueErrorReason.Unspecified,
      `${shownPath} is not a text file${bytes ? ` (${size(bytes)})` : ""}.`,
    );
  return text;
}

/**
 * An edit writes the whole file back as the editor understands it. What is not UTF-8, and was read
 * as if it were, would come back with other characters in places the edit does not touch.
 */
export async function refuseUnreadableText(
  ide: Pick<IDE, "readFile">,
  uri: string,
  shownPath: string,
): Promise<void> {
  const text = await readText(ide, uri, shownPath);
  if (text && !(await ide.readFile(uri)))
    throw new ContinueError(
      ContinueErrorReason.FileTooLarge,
      `${shownPath} is too large to be edited by a tool (over ${size(EDITOR_BYTES)}). Nothing was changed.`,
    );
  if (!text.includes("\uFFFD")) return;
  const disk = await onDisk(uri);
  if (!disk || disk.isDirectory || disk.bytes > MAX_BYTES) return;
  const bytes = await fs.readFile(disk.file).catch(() => undefined);
  if (bytes && !isUtf8(bytes))
    throw new ContinueError(
      ContinueErrorReason.Unspecified,
      `${shownPath} is not UTF-8, so an edit would destroy characters in the rest of it. Nothing was changed. The user can open it in the editor with its encoding ("Reopen with Encoding"), then it can be edited.`,
    );
}
