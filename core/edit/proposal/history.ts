/**
 * Edit history: a bounded record of what the editor engine changed, so that an edit can be
 * reviewed and reverted. It does not replace Git and it does not touch the editor's own undo stack.
 *
 * It holds code (the text before and after, per change), so it lives only in memory and in the
 * extension's own workspace storage on this machine; it is never logged, sent or sampled.
 */

import { EditKind } from "./proposal";

export type HistoryStatus = "applied" | "rejected" | "reverted" | "conflict";

export interface HistoryChange {
  /** 0-based line where the change starts (in the text after it was applied) */
  line: number;
  /** offset of the new text in the document after the change, and a little text around it */
  offset: number;
  ctxBefore: string;
  ctxAfter: string;
  before: string;
  after: string;
  /** text was cut to MAX_TEXT characters */
  truncated?: boolean;
}

export interface HistoryEntry {
  id: string;
  uri: string;
  kind: EditKind;
  group: string;
  description?: string;
  timestamp: number;
  status: HistoryStatus;
  /** why it was not applied (rejected, conflict) */
  note?: string;
  changes: HistoryChange[];
}

export const MAX_ENTRIES = 100;
const MAX_TEXT = 20_000;

export function clip(text: string): { text: string; truncated: boolean } {
  return text.length > MAX_TEXT
    ? { text: text.slice(0, MAX_TEXT), truncated: true }
    : { text, truncated: false };
}

export class EditHistory {
  private entries: HistoryEntry[] = [];
  private listeners = new Set<() => void>();

  constructor(initial: HistoryEntry[] = []) {
    this.entries = initial.slice(-MAX_ENTRIES);
  }

  add(
    entry: Omit<HistoryEntry, "timestamp"> & { timestamp?: number },
  ): HistoryEntry {
    const full: HistoryEntry = {
      ...entry,
      timestamp: entry.timestamp ?? Date.now(),
    };
    this.entries.push(full);
    if (this.entries.length > MAX_ENTRIES)
      this.entries.splice(0, this.entries.length - MAX_ENTRIES);
    this.emit();
    return full;
  }

  /** newest first */
  list(filter?: { uri?: string }): HistoryEntry[] {
    return this.entries
      .filter((e) => !filter?.uri || e.uri === filter.uri)
      .slice()
      .reverse();
  }

  get(id: string): HistoryEntry | undefined {
    return this.entries.find((e) => e.id === id);
  }

  mark(id: string, status: HistoryStatus, note?: string) {
    const e = this.get(id);
    if (e) {
      e.status = status;
      if (note) e.note = note;
      this.emit();
    }
  }

  clear() {
    this.entries = [];
    this.emit();
  }

  toJSON(): HistoryEntry[] {
    return this.entries;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit() {
    for (const l of this.listeners) l();
  }
}

/**
 * Other places in `text` where the same change could be made: the old text of an applied
 * change occurs again, with the same shape. Used for "apply the same edit elsewhere" (Next Edit
 * Lite): no model, only an exact search. Returns the offsets, at most `limit`.
 */
export function findRepeatSites(
  text: string,
  original: string,
  limit = 20,
): number[] {
  if (
    original.trim().length < 3 ||
    (original.includes("\n") === false && original.length < 3)
  ) {
    return [];
  }
  const out: number[] = [];
  for (
    let i = text.indexOf(original);
    i !== -1 && out.length < limit;
    i = text.indexOf(original, i + original.length)
  ) {
    out.push(i);
  }
  return out;
}
