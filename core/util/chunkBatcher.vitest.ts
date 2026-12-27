import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "..";
import { ChunkBatcher } from "./chunkBatcher";

const a = (content: string): ChatMessage => ({ role: "assistant", content });

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe("ChunkBatcher", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("delivers the first chunk immediately, then at most once per interval, chunks unchanged", () => {
    let now = 0;
    const out: ChatMessage[][] = [];
    const b = new ChunkBatcher(
      (m) => out.push(m),
      50,
      () => now,
    );
    b.push([a("1")]);
    expect(out).toHaveLength(1);
    now = 10;
    b.push([a("2")]);
    now = 20;
    b.push([a("3")]);
    expect(out).toHaveLength(1);
    now = 60;
    b.push([a("4")]);
    expect(out).toHaveLength(2);
    // not merged: the reducer must see the chunks exactly as the model produced them
    expect(out[1]).toEqual([a("2"), a("3"), a("4")]);
    expect(b.chunks).toBe(4);
    expect(b.flushes).toBe(2);
  });

  it("flushes pending chunks after the interval when no more arrive", () => {
    let now = 0;
    const out: ChatMessage[][] = [];
    const b = new ChunkBatcher(
      (m) => out.push(m),
      50,
      () => now,
    );
    b.push([a("1")]);
    now = 5;
    b.push([a("2")]);
    expect(out).toHaveLength(1);
    now = 50;
    vi.advanceTimersByTime(50);
    expect(out).toHaveLength(2);
    expect(out[1]).toEqual([a("2")]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("flush() delivers the rest, is idempotent, and cancel() drops what is pending", () => {
    let now = 0;
    const out: ChatMessage[][] = [];
    const b = new ChunkBatcher(
      (m) => out.push(m),
      50,
      () => now,
    );
    b.push([a("1")]);
    now = 1;
    b.push([a("2")]);
    b.flush();
    b.flush();
    expect(out.flat()).toEqual([a("1"), a("2")]);
    expect(vi.getTimerCount()).toBe(0);
    now = 2;
    b.push([a("3")]);
    b.cancel();
    vi.advanceTimersByTime(500);
    expect(out.flat()).toEqual([a("1"), a("2")]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("random streams: nothing is lost, duplicated or reordered, and the last chunk never waits", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rand = rng(seed);
      let now = 1000;
      const out: ChatMessage[][] = [];
      const b = new ChunkBatcher(
        (m) => out.push(m),
        50,
        () => now,
      );
      const pushed: ChatMessage[] = [];
      const n = 1 + Math.floor(rand() * 300);
      for (let i = 0; i < n; i++) {
        // a mixture of text, empty-ish, whitespace and multi-chunk pushes
        const kind = rand();
        const msgs: ChatMessage[] =
          kind < 0.7
            ? [a(`t${i}`)]
            : kind < 0.8
              ? [a(" ")]
              : kind < 0.9
                ? [
                    { role: "thinking", content: `r${i}` },
                    { role: "thinking", content: `s${i}` },
                  ]
                : [
                    {
                      role: "assistant",
                      content: "",
                      toolCalls: [
                        {
                          id: `c${i}`,
                          type: "function",
                          function: { name: "f", arguments: `{"i":${i}` },
                        },
                      ],
                    },
                  ];
        pushed.push(...msgs);
        b.push(msgs);
        const step = Math.floor(rand() * 40);
        now += step;
        vi.advanceTimersByTime(step);
      }
      // the stream ended: the final flush must deliver everything that is still pending
      b.flush();
      expect(out.flat()).toEqual(pushed);
      expect(vi.getTimerCount()).toBe(0);
      expect(b.flushes).toBeLessThanOrEqual(n);
    }
  });

  it("a long quiet period after a burst delivers the burst within one interval", () => {
    let now = 0;
    const out: ChatMessage[][] = [];
    const b = new ChunkBatcher(
      (m) => out.push(m),
      50,
      () => now,
    );
    for (let i = 0; i < 100; i++) {
      now += 1;
      b.push([a(String(i))]);
    }
    const delivered = () => out.flat().length;
    expect(delivered()).toBeLessThan(100);
    vi.advanceTimersByTime(60);
    expect(delivered()).toBe(100); // nothing waits longer than the interval
  });
});
