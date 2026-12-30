import type { AssistantChatMessage, ToolCallDelta } from "core";
import { describe, expect, it } from "vitest";
import {
  handleStreamingToolCallUpdates,
  handleToolCallsInMessage,
} from "./sessionSlice";

/**
 * Tool calls put together from a stream that is cut anywhere: any number of calls, pieces of one
 * character, several pieces in one update, servers that repeat ids or say no index. The seed of a
 * case that fails is in its message.
 */

const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const NAMES = ["read_file", "git_log", "ls", "multi_edit", "grep_search"];
const TEXTS = [
  "a",
  'q"uo\\te',
  "Привіт",
  "🙂🙃",
  "x\ny\t",
  "{}",
  '}{"',
  "\u2028",
  "",
];

const receive = (updates: ToolCallDelta[][]) => {
  const item: any = {
    message: { role: "assistant", content: "" },
    contextItems: [],
  };
  updates.forEach((toolCalls, i) => {
    const message = {
      role: "assistant",
      content: "",
      toolCalls,
    } as AssistantChatMessage;
    if (i === 0) handleToolCallsInMessage(message, item, []);
    else handleStreamingToolCallUpdates(message, item, []);
  });
  return (item.toolCallStates ?? []) as any[];
};
const cut = (s: string, next: () => number, whole: boolean) => {
  const out: string[] = [];
  for (let i = 0; i < s.length;) {
    const n = whole ? s.length : 1 + Math.floor(next() * 6);
    out.push(s.slice(i, i + n));
    i += n;
  }
  return out;
};

describe("calls out of a stream", () => {
  it.each(["ids", "same id", "no ids"] as const)("%s", (server) => {
    for (let seed = 1; seed <= 400; seed++) {
      const next = random(seed);
      const pick = <T>(of: T[]) => of[Math.floor(next() * of.length)];
      const calls = Array.from({ length: 1 + Math.floor(next() * 5) }, () => ({
        name: pick(NAMES),
        args: Object.fromEntries(
          Array.from({ length: Math.floor(next() * 4) }, (_, i) => [
            `k${i}`,
            pick(TEXTS),
          ]),
        ),
      }));
      const whole = next() < 0.2;
      const pieces = calls.flatMap(({ name, args }, index) => {
        const id =
          server === "ids"
            ? `id${index}`
            : server === "same id"
              ? "call_0"
              : undefined;
        const [first, ...rest] = next() < 0.3 ? cut(name, next, whole) : [name];
        return [
          {
            index,
            id,
            type: "function" as const,
            function: { name: first, arguments: "" },
          },
          ...rest.map((n) => ({ index, function: { name: n } })),
          ...cut(JSON.stringify(args), next, whole).map((a) => ({
            index,
            ...(next() < 0.2 && id ? { id } : {}),
            function: { arguments: a },
          })),
        ] as ToolCallDelta[];
      });
      const updates: ToolCallDelta[][] = [];
      for (const p of pieces)
        if (updates.length && next() < 0.4) updates.at(-1)!.push(p);
        else updates.push([p]);
      const got = receive(updates);
      expect(
        got.map((s) => ({
          name: s.toolCall.function.name,
          args: JSON.parse(s.toolCall.function.arguments || "{}"),
        })),
        `${server}, seed ${seed}`,
      ).toEqual(calls);
      const ids = got.map((s) => s.toolCallId);
      expect(ids.every(Boolean), `ids, seed ${seed}`).toBe(true);
      expect(new Set(ids).size, `ids, seed ${seed}`).toBe(calls.length);
    }
  });
});
