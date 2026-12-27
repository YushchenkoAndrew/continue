import type { ChatMessage } from "..";

/**
 * Delivers streamed chat chunks to the UI at most every `intervalMs` instead of once per token.
 * Every chunk is delivered, unchanged and in order, together in one array: the reducer applies
 * them one after the other exactly as if they had arrived one by one, so what ends up in the
 * conversation is identical (the reducer's handling of leading whitespace, <think> tags, tool-call
 * fragments and signatures depends on the individual chunks, so they are deliberately not merged).
 * What goes down is the number of state notifications, and so of React renders and Markdown
 * re-parses of the growing message. The first chunk is delivered at once, so the time to the first
 * visible token does not change.
 */

export class ChunkBatcher {
  private pending: ChatMessage[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastFlush = Number.NEGATIVE_INFINITY;
  chunks = 0;
  flushes = 0;

  constructor(
    private readonly emit: (messages: ChatMessage[]) => void,
    private readonly intervalMs = 50,
    private readonly clock: () => number = Date.now,
  ) {}

  push(messages: ChatMessage[]): void {
    if (!messages.length) return;
    this.chunks++;
    this.pending.push(...messages);
    const due = this.clock() - this.lastFlush >= this.intervalMs;
    if (due) {
      this.flush();
    } else if (this.timer === undefined) {
      // nothing else may arrive for a while: do not leave the text waiting
      const wait = Math.max(
        0,
        this.intervalMs - (this.clock() - this.lastFlush),
      );
      this.timer = setTimeout(() => this.flush(), wait);
    }
  }

  /** Delivers everything that is pending. */
  flush(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.pending.length) return;
    const batch = this.pending;
    this.pending = [];
    this.lastFlush = this.clock();
    this.flushes++;
    this.emit(batch);
  }

  /** Drops what is pending (the stream was stopped). */
  cancel(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pending = [];
  }
}
