/**
 * The task history on disk, in the Continue global folder next to the chat sessions.
 *
 * Two files per task: `<key>.json` (the summary, all a list needs) and `<key>.ops.json` (the
 * operations). There is no shared index, so two editor windows never rewrite each other's
 * entries. Writes are atomic (temporary file, then rename). Size is bounded by task count, age
 * and total bytes. Nothing here logs file contents.
 */
import * as fs from "fs";
import * as path from "path";

import { computeHunks, hashText, hunkSize, invertHunks } from "./hunks";
import type {
  Attempt,
  Hunk,
  OperationRecord,
  OperationStatus,
  OperationType,
  TaskDetail,
  TaskRef,
  TaskStatus,
  TaskSummary,
} from "./types";
import { taskStatus } from "./types";

export const FORMAT = 1;
/** Text kept for one operation; a larger change is recorded but cannot be reverted. */
export const MAX_OP_CHARS = 400_000;
const MAX_DESCRIPTION = 200;
const MAX_NOTES = 10;

export interface Retention {
  maxTasks: number;
  maxDays: number;
  maxBytes: number;
}

export const DEFAULT_RETENTION: Retention = {
  maxTasks: 200,
  maxDays: 30,
  maxBytes: 50 * 1024 * 1024,
};

export interface NewOperation {
  type: OperationType;
  uri: string;
  toUri?: string;
  status: OperationStatus;
  description?: string;
  /** text before and after; `after` is the proposed text of a rejected or conflicted change */
  before?: string;
  after?: string;
  /** used instead of computing them from before/after (partial attribution) */
  hunks?: Hunk[];
  toolCallId?: string;
  tool?: string;
  note?: string;
  partial?: boolean;
  internal?: boolean;
  revertOf?: string;
}

export interface ListFilter {
  /** only tasks that had one of these workspace folders open */
  workspaces?: string[];
  status?: TaskStatus;
  query?: string;
  limit?: number;
}

export interface JournalDeps {
  now?: () => number;
  /** files whose contents must never be copied into the history */
  isSensitive?: (uri: string) => boolean;
  retention?: () => Retention;
}

const emptyCounts = (): TaskSummary["counts"] => ({
  applied: 0,
  rejected: 0,
  failed: 0,
  conflicted: 0,
  reverted: 0,
});

/** Path of `uri` inside the workspace folder that holds it, for display. */
export function displayPath(uri: string, workspaces: string[]): string {
  const dir = workspaces.find((w) =>
    uri.startsWith(w.replace(/\/$/, "") + "/"),
  );
  const rest = dir ? uri.slice(dir.replace(/\/$/, "").length + 1) : uri;
  try {
    return decodeURIComponent(rest);
  } catch {
    return rest;
  }
}

export class TaskJournal {
  private counter = 0;
  private listeners = new Set<() => void>();

  constructor(
    public readonly dir: string,
    private readonly deps: JournalDeps = {},
  ) {}

  private now() {
    return (this.deps.now ?? Date.now)();
  }

  onDidChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ---- files -----------------------------------------------------------------------------

  private key(taskId: string) {
    return hashText(taskId).slice(0, 20);
  }

  private summaryFile(key: string) {
    return path.join(this.dir, `${key}.json`);
  }

  private opsFile(key: string) {
    return path.join(this.dir, `${key}.ops.json`);
  }

  private write(file: string, value: unknown) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  /** The parsed file, or undefined. A damaged file is set aside, not deleted and not fatal. */
  private read<T extends { v: number }>(file: string): T | undefined {
    let raw: string;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      return undefined;
    }
    let value: any;
    try {
      value = JSON.parse(raw);
    } catch {
      value = undefined;
    }
    if (value && typeof value.v === "number") {
      // written by a newer version: leave it alone
      return value.v === FORMAT ? (value as T) : undefined;
    }
    try {
      fs.renameSync(file, `${file}.corrupt`);
    } catch {
      // another window moved it first
    }
    return undefined;
  }

  private keys(): string[] {
    try {
      const names = fs.readdirSync(this.dir);
      const keys = new Set<string>();
      for (const name of names) {
        const m = /^([0-9a-f]{20})(\.ops)?\.json$/.exec(name);
        if (m) keys.add(m[1]);
      }
      return [...keys];
    } catch {
      return [];
    }
  }

  private loadKey(key: string): TaskDetail | undefined {
    const ops = this.read<TaskDetail>(this.opsFile(key));
    if (!ops || !Array.isArray(ops.ops)) return undefined;
    return ops;
  }

  /** The summary; rebuilt from the operations when its own file is lost or damaged. */
  private summary(key: string): TaskSummary | undefined {
    const s = this.read<TaskSummary>(this.summaryFile(key));
    if (s?.id && s.counts) return s;
    const detail = this.loadKey(key);
    if (!detail) return undefined;
    const { ops: _, ...rest } = detail;
    this.write(this.summaryFile(key), rest);
    return rest;
  }

  private save(task: TaskDetail) {
    const counts = emptyCounts();
    const files = new Set<string>();
    let operations = 0;
    for (const op of task.ops) {
      if (op.internal) continue;
      if (op.status === "applied" || op.status === "reverted") {
        if (!op.revertOf) files.add(op.path);
      }
      if (op.revertOf) continue;
      counts[op.status]++;
      operations++;
    }
    task.counts = counts;
    task.operations = operations;
    task.files = [...files];
    task.updatedAt = this.now();
    const key = this.key(task.id);
    const { ops: _, ...summary } = task;
    this.write(this.opsFile(key), task);
    this.write(this.summaryFile(key), summary);
    for (const l of this.listeners) l();
  }

  private open(ref: TaskRef, workspaces: string[]): TaskDetail {
    const existing = this.loadKey(this.key(ref.id));
    if (existing) {
      existing.workspaces = [
        ...new Set([...existing.workspaces, ...workspaces]),
      ];
      return existing;
    }
    this.prune();
    const now = this.now();
    return {
      v: FORMAT,
      id: ref.id,
      description: ref.description
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_DESCRIPTION),
      source: ref.source,
      sessionId: ref.sessionId,
      workspaces,
      createdAt: now,
      updatedAt: now,
      files: [],
      operations: 0,
      counts: emptyCounts(),
      notes: [],
      ops: [],
    };
  }

  // ---- recording -------------------------------------------------------------------------

  record(
    ref: TaskRef,
    workspaces: string[],
    operation: NewOperation,
  ): OperationRecord {
    const task = this.open(ref, workspaces);
    const record = this.build(task, operation);
    // a task that goes on after it was finished is open again
    if (!record.revertOf) {
      task.finishedAt = undefined;
      task.outcome = undefined;
    }
    task.ops.push(record);
    this.save(task);
    return record;
  }

  private build(task: TaskDetail, op: NewOperation): OperationRecord {
    const now = this.now();
    const record: OperationRecord = {
      id: `${now.toString(36)}-${(this.counter++).toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`,
      type: op.type,
      uri: op.uri,
      toUri: op.toUri,
      path: displayPath(op.uri, task.workspaces),
      status: op.status,
      description: (op.description ?? "").slice(0, MAX_DESCRIPTION),
      time: now,
      toolCallId: op.toolCallId,
      tool: op.tool,
      note: op.note,
      partial: op.partial,
      internal: op.internal,
      revertOf: op.revertOf,
      hunks: [],
    };
    let { before } = op;
    const { after } = op;
    if (before !== undefined) record.beforeHash = hashText(before);
    if (after !== undefined) record.afterHash = hashText(after);
    if (this.deps.isSensitive?.(op.uri)) {
      record.notStored = "sensitive";
      return record;
    }

    // Bookkeeping files are rewritten after every step: keep one operation per task and file.
    if (op.internal && op.status === "applied" && before !== undefined) {
      const i = task.ops.findIndex(
        (o) => o.internal && o.uri === op.uri && o.status === "applied",
      );
      const last = task.ops[i];
      if (last && last.afterHash === record.beforeHash) {
        const first = invertHunks(before, last.hunks, true);
        if (first.ok) {
          before = first.text;
          record.type = last.type;
          record.beforeHash = last.beforeHash;
          record.id = last.id;
          task.ops.splice(i, 1);
        }
      }
    }

    const hunks =
      op.hunks ??
      (before !== undefined || after !== undefined
        ? computeHunks(before ?? "", after ?? "")
        : []);
    if (record.type === "delete") {
      if ((before?.length ?? 0) > MAX_OP_CHARS) record.notStored = "too-large";
      else record.deleted = before;
    }
    if (hunkSize(hunks) > MAX_OP_CHARS) record.notStored = "too-large";
    else record.hunks = hunks;
    return record;
  }

  note(ref: TaskRef, workspaces: string[], note: string) {
    const task = this.open(ref, workspaces);
    if (task.notes.includes(note) || task.notes.length >= MAX_NOTES) return;
    task.notes.push(note);
    this.save(task);
  }

  /**
   * The task's turn is over. `attempts` are the edits the user rejected or that failed before
   * anything could record them; they make the task even if it changed nothing.
   */
  finish(
    ref: TaskRef,
    workspaces: string[],
    outcome: NonNullable<TaskSummary["outcome"]>,
    attempts: (Attempt & { uris: string[] })[] = [],
  ) {
    let task = this.loadKey(this.key(ref.id));
    const unknown = attempts.filter(
      (a) => !task?.ops.some((o) => o.toolCallId === a.toolCallId),
    );
    if (unknown.length) {
      task = this.open(ref, workspaces);
      for (const a of unknown) {
        for (const uri of a.uris) {
          task.ops.push(
            this.build(task, {
              type: "modify",
              uri,
              status: a.status,
              toolCallId: a.toolCallId,
              tool: a.tool,
              note: a.note?.slice(0, 300),
              description: ref.description,
            }),
          );
        }
      }
    }
    // nothing was ever recorded for this task: it does not exist in the history
    if (!task) return;
    task.finishedAt = this.now();
    task.outcome = outcome;
    this.save(task);
  }

  /** The file was touched again right after an operation (format on save): that is part of it. */
  amend(taskId: string, opId: string, previous: string, next: string) {
    if (previous === next) return;
    const task = this.loadKey(this.key(taskId));
    const op = task?.ops.find((o) => o.id === opId);
    if (!task || !op || op.partial || op.notStored) return;
    if (op.afterHash !== hashText(previous)) return;
    const before = invertHunks(previous, op.hunks, true);
    if (!before.ok) return;
    const hunks = computeHunks(before.text, next);
    if (hunkSize(hunks) > MAX_OP_CHARS) return;
    op.hunks = hunks;
    op.afterHash = hashText(next);
    this.save(task);
  }

  /** Mark operations reverted by the given revert operations. */
  markReverted(taskId: string, pairs: { opId: string; by: string }[]) {
    const task = this.loadKey(this.key(taskId));
    if (!task) return;
    for (const { opId, by } of pairs) {
      const op = task.ops.find((o) => o.id === opId);
      if (!op) continue;
      op.status = "reverted";
      op.revertedBy = by;
      op.revertedAt = this.now();
    }
    this.save(task);
  }

  /** The editor renamed a file: its recorded changes now live at the new path. */
  renamed(oldUri: string, newUri: string) {
    const under = (uri: string) =>
      uri === oldUri || uri.startsWith(`${oldUri}/`);
    for (const key of this.keys()) {
      const summary = this.summary(key);
      if (!summary) continue;
      const task = this.loadKey(key);
      if (!task?.ops.some((o) => under(o.toUri ?? o.uri))) continue;
      for (const op of task.ops) {
        const at = op.toUri ?? op.uri;
        if (!under(at)) continue;
        const moved = newUri + at.slice(oldUri.length);
        op.note =
          `${op.note ? `${op.note}; ` : ""}renamed from ${op.path}`.slice(
            0,
            300,
          );
        if (op.toUri) op.toUri = moved;
        else op.uri = moved;
        op.path = displayPath(moved, task.workspaces);
      }
      this.save(task);
    }
  }

  // ---- reading ---------------------------------------------------------------------------

  get(taskId: string): TaskDetail | undefined {
    return this.loadKey(this.key(taskId));
  }

  /** Newest first. Reads summaries only, never the changes. */
  list(filter: ListFilter = {}): TaskSummary[] {
    const query = filter.query?.trim().toLowerCase();
    const all: TaskSummary[] = [];
    for (const key of this.keys()) {
      const s = this.summary(key);
      // bookkeeping and notes alone are not something to review
      if (!s || (s.operations === 0 && s.files.length === 0)) continue;
      if (
        filter.workspaces &&
        !s.workspaces.some((w) => filter.workspaces!.includes(w))
      ) {
        continue;
      }
      if (filter.status && taskStatus(s) !== filter.status) continue;
      if (
        query &&
        !s.description.toLowerCase().includes(query) &&
        !s.files.some((f) => f.toLowerCase().includes(query))
      ) {
        continue;
      }
      all.push(s);
    }
    all.sort((a, b) => b.updatedAt - a.updatedAt);
    return filter.limit ? all.slice(0, filter.limit) : all;
  }

  // ---- removing --------------------------------------------------------------------------

  private removeKey(key: string) {
    for (const file of [this.summaryFile(key), this.opsFile(key)]) {
      fs.rmSync(file, { force: true });
    }
  }

  remove(taskId: string) {
    this.removeKey(this.key(taskId));
    for (const l of this.listeners) l();
  }

  /** Delete the history (of the given workspaces only, when given). Returns how many tasks. */
  clear(workspaces?: string[]): number {
    let removed = 0;
    for (const key of this.keys()) {
      const s = this.summary(key);
      if (workspaces && !s?.workspaces.some((w) => workspaces.includes(w))) {
        continue;
      }
      this.removeKey(key);
      removed++;
    }
    if (!workspaces) {
      for (const name of this.otherFiles()) {
        fs.rmSync(path.join(this.dir, name), { force: true });
      }
    }
    for (const l of this.listeners) l();
    return removed;
  }

  private otherFiles(): string[] {
    try {
      return fs.readdirSync(this.dir).filter((n) => /\.(tmp|corrupt)$/.test(n));
    } catch {
      return [];
    }
  }

  /** Apply the retention limits; the newest tasks are kept. */
  prune() {
    const { maxTasks, maxDays, maxBytes } =
      this.deps.retention?.() ?? DEFAULT_RETENTION;
    const size = (file: string) => {
      try {
        return fs.statSync(file);
      } catch {
        return undefined;
      }
    };
    const tasks = this.keys()
      .map((key) => {
        const ops = size(this.opsFile(key));
        const summary = size(this.summaryFile(key));
        return {
          key,
          time: (ops ?? summary)?.mtimeMs ?? 0,
          bytes: (ops?.size ?? 0) + (summary?.size ?? 0),
          updatedAt: this.summary(key)?.updatedAt,
        };
      })
      .sort((a, b) => (b.updatedAt ?? b.time) - (a.updatedAt ?? a.time));
    const oldest = this.now() - maxDays * 86_400_000;
    let bytes = 0;
    tasks.forEach((t, i) => {
      bytes += t.bytes;
      if (
        // room for the task that is about to be written
        i >= maxTasks - 1 ||
        (t.updatedAt ?? t.time) < oldest ||
        bytes > maxBytes
      ) {
        this.removeKey(t.key);
      }
    });
    for (const name of this.otherFiles()) {
      const file = path.join(this.dir, name);
      const stat = size(file);
      if (stat && stat.mtimeMs < oldest) fs.rmSync(file, { force: true });
    }
  }
}
