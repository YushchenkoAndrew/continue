import type { ChatMessage } from "core";
import { ChunkBatcher } from "core/util/chunkBatcher";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import sessionReducer, { streamUpdate } from "./sessionSlice";

const ids = vi.hoisted(() => ({ n: 0 }));
vi.mock("uuid", () => ({ v4: () => `id-${++ids.n}` }));

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const initial = () => {
  const base = sessionReducer(undefined, { type: "@@init" });
  return {
    ...base,
    isStreaming: true,
    history: [
      {
        message: { id: "u1", role: "user", content: "question" },
        contextItems: [],
      },
    ],
  } as any;
};

const PIECES = [
  "Hello",
  " world",
  "\n\n",
  " ",
  "```ts\nconst a = 1;\n```",
  "<think>",
  "</think>",
  "<think>plan</think>done",
  "reasoning step",
  "\n",
  "ünï©ode ✓",
  "Sure.<think>",
  "x</think>y",
];

function randomStream(rand: () => number): ChatMessage[][] {
  const chunks: ChatMessage[][] = [];
  const n = 1 + Math.floor(rand() * 120);
  let callId = 0;
  let inCall = false;
  for (let i = 0; i < n; i++) {
    const r = rand();
    const piece = PIECES[Math.floor(rand() * PIECES.length)];
    if (r < 0.55) {
      chunks.push([{ role: "assistant", content: piece }]);
    } else if (r < 0.7) {
      chunks.push([{ role: "thinking", content: piece }]);
    } else if (r < 0.75) {
      chunks.push([
        { role: "thinking", content: "", signature: `sig${i}` } as any,
      ]);
    } else if (r < 0.95) {
      // a tool call arriving in fragments; the id/name come with the first fragment only
      if (!inCall || rand() < 0.15) {
        callId++;
        inCall = true;
        chunks.push([
          {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                id: `call${callId}`,
                type: "function",
                function: { name: "read_file", arguments: '{"fi' },
              },
            ],
          },
        ]);
      } else {
        chunks.push([
          {
            role: "assistant",
            content: "",
            toolCalls: [
              {
                type: "function",
                function: { name: "", arguments: `le${i}"` },
              } as any,
            ],
          },
        ]);
      }
    } else {
      // two messages in one chunk array, as some providers send
      chunks.push([
        { role: "assistant", content: piece },
        { role: "assistant", content: " more" },
      ]);
    }
  }
  return chunks;
}

function applyOneByOne(chunks: ChatMessage[][]) {
  ids.n = 0;
  let state = initial();
  for (const c of chunks) state = sessionReducer(state, streamUpdate(c));
  return state.history;
}

function applyBatched(
  chunks: ChatMessage[][],
  rand: () => number,
  maxStep = 45,
) {
  ids.n = 0;
  let state = initial();
  let now = 0;
  const b = new ChunkBatcher(
    (m) => {
      state = sessionReducer(state, streamUpdate(m));
    },
    50,
    () => now,
  );
  for (const c of chunks) {
    b.push(c);
    const step = Math.floor(rand() * maxStep);
    now += step;
    vi.advanceTimersByTime(step);
  }
  b.flush(); // end of stream
  return { history: state.history, flushes: b.flushes };
}

/** Everything except wall-clock times (they depend on when the update was applied). */
const withoutTimes = (history: unknown) =>
  JSON.parse(
    JSON.stringify(history, (k, v) =>
      k === "startAt" || k === "endAt" ? undefined : v,
    ),
  );

describe("batched streaming updates give the same conversation as one update per chunk", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("500 random streams (text, thinking, <think> tags, whitespace, split tool calls, multi-message chunks)", () => {
    let flushes = 0;
    let chunkCount = 0;
    for (let seed = 1; seed <= 500; seed++) {
      const chunks = randomStream(rng(seed));
      const expected = applyOneByOne(chunks);
      const got = applyBatched(chunks, rng(seed * 7919));
      expect(withoutTimes(got.history), `seed ${seed}`).toEqual(
        withoutTimes(expected),
      );
      flushes += got.flushes;
      chunkCount += chunks.length;
    }
    // batching really reduced the number of updates
    expect(flushes).toBeLessThan(chunkCount);
  });

  it("a complete <think>…</think> chunk in the middle of a batch does not swallow the chunks after it", () => {
    const chunks: ChatMessage[][] = [
      [{ role: "assistant", content: "<think>plan</think>answer" }],
      [{ role: "assistant", content: " more text" }],
      [{ role: "assistant", content: " and more" }],
    ];
    ids.n = 0;
    let state = initial();
    state = sessionReducer(state, streamUpdate(chunks.flat()));
    const text = state.history
      .filter((h: any) => h.message.role === "assistant")
      .map((h: any) => h.message.content)
      .join("|");
    expect(text).toContain("more text");
    expect(text).toContain("and more");
  });

  it("a very large response is delivered completely", () => {
    const n = 20000;
    const chunks: ChatMessage[][] = [];
    for (let i = 0; i < n; i++)
      chunks.push([{ role: "assistant", content: `w${i} ` }]);
    const expectedLen = chunks.reduce(
      (a, c) => a + (c[0].content as string).length,
      0,
    );
    const { history, flushes } = applyBatched(chunks, rng(5), 3);
    const last = history[history.length - 1].message.content as string;
    expect(last.length).toBe(expectedLen);
    expect(last.startsWith("w0 w1 w2 ")).toBe(true);
    expect(last.endsWith(`w${n - 1} `)).toBe(true);
    expect(flushes).toBeLessThan(n / 5);
  });
});
