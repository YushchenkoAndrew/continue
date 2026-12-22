import fs from "fs";
import { readPathMode, type PathMode } from "./devDataSanitize.js";

/**
 * Local development-data logging: what is written, how much, and how it is written.
 *
 * - Content (prompts, completions, code) is only written when the user asks for it:
 *     CONTINUE_DEV_DATA_LOG=full      everything the event schemas allow (prompts, completions, code)
 *     CONTINUE_DEV_DATA_LOG=metrics   events without content (the default)
 *     CONTINUE_DEV_DATA_LOG=off       nothing is written
 *   CONTINUE_DEV_DATA_MAX_MB (default 10) caps one file, CONTINUE_DEV_DATA_MAX_FILES (default 3)
 *   is how many files are kept per event type (the live one plus rotated ones).
 * - Even content-free events name the file they are about. File paths are reduced to their extension
 *   unless CONTINUE_DEV_DATA_PATHS=hash (stable salted hash) or =full (as is); see devDataSanitize.ts.
 * - Writing never blocks the caller: lines are queued in memory (bounded) and appended in the
 *   background, one file at a time. A failing disk drops lines and backs off; it never throws.
 * - Performance traces (core/util/perfTrace.ts) are separate: they live in memory only and never
 *   contain content.
 */

export type DevDataMode = "off" | "metrics" | "full";

export interface DevDataSettings {
  mode: DevDataMode;
  /** how file paths in content-free events are written, see devDataSanitize.ts */
  paths: PathMode;
  maxFileBytes: number;
  maxFiles: number;
}

const MB = 1024 * 1024;

function intInRange(
  raw: string | undefined,
  def: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === "") return def;
  const n = Number(raw);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

export function readDevDataSettings(
  env: Record<string, string | undefined> = process.env,
): DevDataSettings {
  const m = (env.CONTINUE_DEV_DATA_LOG ?? "").trim().toLowerCase();
  const mode: DevDataMode =
    m === "full" || m === "off" || m === "metrics" ? m : "metrics";
  return {
    mode,
    paths: readPathMode(env),
    maxFileBytes: Math.round(
      intInRange(env.CONTINUE_DEV_DATA_MAX_MB, 10, 0.1, 1024) * MB,
    ),
    maxFiles: Math.round(intInRange(env.CONTINUE_DEV_DATA_MAX_FILES, 3, 1, 20)),
  };
}

interface FsLike {
  promises: Pick<
    typeof fs.promises,
    "appendFile" | "stat" | "rename" | "unlink"
  >;
}

export interface WriterOptions {
  settings: () => DevDataSettings;
  /** lines waiting to be written, in bytes; beyond this the oldest are dropped */
  maxQueueBytes?: number;
  fsImpl?: FsLike;
  now?: () => number;
}

interface Pending {
  file: string;
  line: string;
  bytes: number;
}

const FAILURES_BEFORE_BACKOFF = 3;
const BACKOFF_MS = 60_000;

export class BoundedAppendLog {
  private queue: Pending[] = [];
  private queuedBytes = 0;
  private draining: Promise<void> | undefined;
  private sizes = new Map<string, number>();
  private failures = 0;
  private pausedUntil = 0;
  readonly counts = { written: 0, dropped: 0, failures: 0, rotations: 0 };

  private readonly fsImpl: FsLike;
  private readonly now: () => number;
  private readonly maxQueueBytes: number;

  constructor(private readonly opts: WriterOptions) {
    this.fsImpl = opts.fsImpl ?? fs;
    this.now = opts.now ?? Date.now;
    this.maxQueueBytes = opts.maxQueueBytes ?? 2 * MB;
  }

  /** Queues one line (without newline). Returns immediately and never throws. */
  write(file: string, line: string): void {
    try {
      if (this.opts.settings().mode === "off") return;
      if (this.now() < this.pausedUntil) {
        this.counts.dropped++;
        return;
      }
      const text = line + "\n";
      const bytes = Buffer.byteLength(text);
      if (bytes > this.maxQueueBytes) {
        this.counts.dropped++;
        return;
      }
      this.queue.push({ file, line: text, bytes });
      this.queuedBytes += bytes;
      while (this.queuedBytes > this.maxQueueBytes && this.queue.length > 1) {
        const old = this.queue.shift()!;
        this.queuedBytes -= old.bytes;
        this.counts.dropped++;
      }
      this.draining ??= this.drain().finally(() => {
        this.draining = undefined;
      });
    } catch {
      this.counts.dropped++;
    }
  }

  /** Resolves when everything queued so far has been written or dropped. For tests and shutdown. */
  async flush(): Promise<void> {
    while (this.draining) await this.draining;
  }

  private async drain(): Promise<void> {
    // let the caller's current work finish first: writing starts on a later turn of the event loop
    await new Promise<void>((r) => setImmediate(r));
    while (this.queue.length) {
      const item = this.queue.shift()!;
      this.queuedBytes -= item.bytes;
      try {
        await this.append(item);
        this.failures = 0;
      } catch {
        this.counts.failures++;
        this.counts.dropped++;
        if (++this.failures >= FAILURES_BEFORE_BACKOFF) {
          this.pausedUntil = this.now() + BACKOFF_MS;
          this.counts.dropped += this.queue.length;
          this.queue = [];
          this.queuedBytes = 0;
          this.failures = 0;
        }
      }
    }
  }

  private async append(item: Pending): Promise<void> {
    const { maxFileBytes, maxFiles } = this.opts.settings();
    let size = this.sizes.get(item.file);
    if (size === undefined) {
      try {
        size = (await this.fsImpl.promises.stat(item.file)).size;
      } catch {
        size = 0; // does not exist yet
      }
    }
    if (size > 0 && size + item.bytes > maxFileBytes) {
      await this.rotate(item.file, maxFiles);
      size = 0;
      this.counts.rotations++;
    }
    await this.fsImpl.promises.appendFile(item.file, item.line);
    this.sizes.set(item.file, size + item.bytes);
    this.counts.written++;
  }

  /** file -> file.1 -> file.2 ...; the oldest beyond `maxFiles` (live file included) is deleted. */
  private async rotate(file: string, maxFiles: number): Promise<void> {
    const keep = Math.max(0, maxFiles - 1); // rotated files to keep
    const p = this.fsImpl.promises;
    // anything beyond the limit left from an earlier, larger setting
    for (let i = keep + 1; i <= keep + 3; i++) {
      await p.unlink(`${file}.${i}`).catch(() => undefined);
    }
    if (keep === 0) {
      await p.unlink(file).catch(() => undefined);
    } else {
      await p.unlink(`${file}.${keep}`).catch(() => undefined);
      for (let i = keep - 1; i >= 1; i--) {
        await p
          .rename(`${file}.${i}`, `${file}.${i + 1}`)
          .catch(() => undefined);
      }
      await p.rename(file, `${file}.1`);
    }
    this.sizes.set(file, 0);
  }
}
