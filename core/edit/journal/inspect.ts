/**
 * What accepted edits left behind: is the change on disk, and what exactly changed. Read from the
 * task history and the files themselves, so it says what happened and not what was intended.
 */
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";

import type { IDE } from "../..";
import { redactKeyLines, redactSecrets } from "../../git/gitCore";
import { resolveInputPath } from "../../util/pathResolver";
import { withoutBom } from "../../util/textHash";
import type { TaskJournal } from "./store";
import type { Hunk, OperationRecord } from "./types";

export type ChangeOnDisk =
  /** the file on disk is what the editor shows */
  | "saved"
  /** the editor holds text that is not on disk */
  | "unsaved"
  /** there is no such file */
  | "missing"
  /** not a local file, or it could not be read */
  | "unknown";

export interface ChangeToInspect {
  /** tool call that made the change */
  op: string;
  files: string[];
  /** Just accepted: give saving a moment before calling it unsaved. */
  settle?: boolean;
}

export interface InspectedChange {
  op: string;
  path: string;
  state: ChangeOnDisk;
  added: number;
  removed: number;
  /** Changed lines with their line numbers, bounded. Absent when the history has none. */
  diff?: string;
}

const MAX_DIFF_LINES = 60;
const MAX_LINE = 200;
const MAX_COMPARED_BYTES = 90_000;

const sameText = (a: string, b: string) =>
  withoutBom(a).replace(/\r\n/g, "\n") === withoutBom(b).replace(/\r\n/g, "\n");

export function renderHunks(hunks: Hunk[], max = MAX_DIFF_LINES): string {
  const out: string[] = [];
  for (const h of hunks) {
    out.push(`@@ line ${h.line + 1}`);
    for (const l of h.before) out.push(`-${l}`);
    for (const l of h.after) out.push(`+${l}`);
  }
  const shown = out
    .slice(0, max)
    .map((l) => (l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)}…` : l));
  if (out.length > max) shown.push(`… ${out.length - max} more lines`);
  return redactSecrets(redactKeyLines(shown).join("\n")); // as in a Git diff
}

/** Saving goes on for a moment after an edit was accepted: formatting, sorted imports. */
const SETTLE_MS = [100, 200, 400];

async function onDisk(
  ide: IDE,
  uri: string,
  settle = false,
): Promise<ChangeOnDisk> {
  let state = await compare(ide, uri);
  for (const ms of settle ? SETTLE_MS : []) {
    if (state !== "unsaved") break;
    await new Promise((r) => setTimeout(r, ms));
    state = await compare(ide, uri);
  }
  return state;
}

async function compare(ide: IDE, uri: string): Promise<ChangeOnDisk> {
  // the editor shows the cells of a notebook, not the text of its file
  if (!uri.startsWith("file:") || uri.endsWith(".ipynb")) return "unknown";
  let disk: string;
  try {
    disk = fs.readFileSync(fileURLToPath(uri), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT"
      ? "missing"
      : "unknown";
  }
  // not UTF-8: the editor decodes it differently
  if (disk.includes("\uFFFD")) return "unknown";
  try {
    const shown = await ide.readFile(uri);
    // editors hand out large files cut off, or not at all
    if (
      disk.length > shown.length &&
      Buffer.byteLength(disk) > MAX_COMPARED_BYTES
    )
      return "unknown";
    return sameText(disk, shown) ? "saved" : "unsaved";
  } catch {
    return "unknown";
  }
}

export async function inspectChanges(
  ide: IDE,
  journal: Pick<TaskJournal, "get">,
  request: { journalTask: string; changes: ChangeToInspect[] },
): Promise<InspectedChange[]> {
  const recorded = journal.get(request.journalTask)?.ops ?? [];
  const out: InspectedChange[] = [];
  for (const change of request.changes) {
    const ops = recorded.filter(
      (o) =>
        o.toolCallId === change.op && o.status === "applied" && !o.internal,
    );
    for (const o of ops) out.push(await fromRecord(ide, change, o));
    if (ops.length > 0) continue;
    // an edit the history does not know (another editor, history switched off): the files tell
    for (const file of change.files) {
      const uri = (await resolveInputPath(ide, file).catch(() => null))?.uri;
      out.push({
        op: change.op,
        path: file,
        state: uri ? await onDisk(ide, uri, change.settle) : "missing",
        added: 0,
        removed: 0,
      });
    }
  }
  return out;
}

async function fromRecord(
  ide: IDE,
  { op, settle }: ChangeToInspect,
  record: OperationRecord,
): Promise<InspectedChange> {
  const state = await onDisk(ide, record.toUri ?? record.uri, settle);
  const count = (side: "before" | "after") =>
    record.hunks.reduce((n, h) => n + h[side].length, 0);
  return {
    op,
    path: record.path,
    // a deleted file is supposed to be gone
    state: record.type === "delete" && state === "missing" ? "saved" : state,
    added: count("after"),
    removed: count("before"),
    // the text of a new file is what the model just wrote
    diff:
      record.type === "modify" && record.hunks.length > 0
        ? renderHunks(record.hunks)
        : undefined,
  };
}
