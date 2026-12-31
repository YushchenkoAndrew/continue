import { expect, it } from "vitest";
import { handleStreamingToolCallUpdates } from "./sessionSlice";

function dice(seed: number) {
  let r = (seed * 7919 + 17) % 2147483647;
  const next = () => (r = (r * 48271) % 2147483647) / 2147483647;
  const upTo = (n: number) => Math.floor(next() * n);
  return { next, upTo, one: <X>(l: X[]): X => l[upTo(l.length)] };
}
const NAMES = ["read_file", "read_file_range", "git_log", "ls"];

it("several calls, cut anywhere and mixed with each other, come out whole and in order", () => {
  for (let seed = 1; seed <= 400; seed++) {
    const d = dice(seed);
    // with a place in the list, as servers send them; some give no ids, some the same one each time
    const ids = d.one(["own", "none", "same"]);
    const calls = Array.from({ length: 1 + d.upTo(4) }, (_, index) => ({
      index,
      name: d.one(NAMES),
      args: JSON.stringify({
        filepath: `src/${index}.ts`,
        text: Array.from({ length: d.upTo(20) }, () =>
          d.one(['"', "\\", "{", "}", "ю", "🎉", "\n", "a"]),
        ).join(""),
      }),
    }));
    const queues = calls.map((c) => {
      const pieces: any[] = [
        {
          index: c.index,
          type: "function",
          ...(ids !== "none" && { id: ids === "own" ? `c${c.index}` : "call" }),
          function: { name: c.name, arguments: "" },
        },
      ];
      for (let at = 0; at < c.args.length;) {
        const n = 1 + d.upTo(9);
        pieces.push({
          index: c.index,
          function: { arguments: c.args.slice(at, at + n) },
        });
        at += n;
      }
      return pieces;
    });
    const item: any = {
      message: { role: "assistant", content: "", id: "m" },
      contextItems: [],
    };
    // a call begins before the next one does; after that their pieces come in any order
    const sent: any[] = [queues[0].shift()];
    let open = 1;
    while (queues.some((q) => q.length)) {
      const ready = queues.slice(0, open).filter((q) => q.length);
      if (open < queues.length && (ready.length === 0 || d.next() < 0.3)) {
        sent.push(queues[open++].shift());
        continue;
      }
      sent.push(d.one(ready).shift());
    }
    // and several of them can come with one update
    while (sent.length)
      handleStreamingToolCallUpdates(
        {
          role: "assistant",
          content: "",
          toolCalls: sent.splice(0, 1 + d.upTo(3)),
        } as any,
        item,
      );
    const got = item.toolCallStates;
    expect(
      got.map((s: any) => [
        s.toolCall.function.name,
        s.toolCall.function.arguments,
      ]),
      `case ${seed} (${ids})`,
    ).toEqual(calls.map((c) => [c.name, c.args]));
    expect(new Set(got.map((s: any) => s.toolCallId)).size).toBe(calls.length);
    for (const [i, s] of got.entries())
      expect(s.parsedArgs, `case ${seed}`).toEqual(JSON.parse(calls[i].args));
  }
});
