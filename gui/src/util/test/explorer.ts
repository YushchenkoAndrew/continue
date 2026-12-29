/**
 * A stand-in model for long tasks. Like `investigator` it knows nothing but the request it is
 * given: before every step it checks whether the facts it has collected are still in there. It
 * takes what it gets: from the outline of a file it reads the block that carries the name it looks
 * for, from a cut file it reads on. And it has the habits that were reported.
 */
import type { ChatMessage } from "core";
import type { Fact } from "./largeProjects";
import type { Call, Step } from "./replayHarness";

const plain = (m: ChatMessage) =>
  typeof m.content === "string"
    ? m.content
    : (m.content as any[]).map((p) => p.text ?? "").join("\n");

export interface Plan {
  facts: Fact[];
  /** Calls it makes whatever it knows, from this many facts on: the opening, and habits. */
  habits: [number, Call[]][];
  /** The work itself, with the facts that have to be in front of it for each step. */
  work: { needs?: Fact[]; step: Step }[];
}

const MAX_STEPS = 80;

export function explorer(plan: Plan) {
  const had = new Set<Fact>();
  /** Calls made to get back a fact that was collected once and is not in the request any more. */
  const lost: string[] = [];
  const queues = plan.habits.map(([from, calls]) => ({
    from,
    calls: [...calls],
  }));
  const tried = new Map<string, number>();
  let at = 0;
  let steps = 0;

  /** The next call that gets this fact, judged by what the request shows of its file. */
  function fetch(f: Fact, messages: ChatMessage[]): Call {
    const own = messages
      .filter((m) => m.role === "tool")
      .map(plain)
      .filter((t) => t.includes(f.file) || t.includes(f.file.split("/").pop()!))
      .reverse();
    const n = (tried.get(f.file) ?? 0) + 1;
    tried.set(f.file, n);
    for (const text of own) {
      // a row of an outline: `120-131 method cancelOrder`, or a hit of a search: `120: …`
      const row = text
        .split("\n")
        .map((l) => /^\s*(\d+)-(\d+) (.*)$/.exec(l))
        .filter((m) => m && m[3].includes(f.symbol))
        .at(-1);
      if (row && n < 6)
        return [
          "read_file",
          {
            filepath: f.file,
            startLine: Number(row[1]),
            endLine: Number(row[2]),
          },
        ];
      const next = /Continue with startLine=(\d+)/.exec(text);
      if (next && n < 6)
        return ["read_file", { filepath: f.file, startLine: Number(next[1]) }];
    }
    if (n >= 3 && n % 2)
      return ["read_symbol", { filepath: f.file, symbol: f.symbol }];
    return ["read_file", { filepath: f.file }];
  }

  const next = (messages: ChatMessage[]): Step => {
    if (++steps > MAX_STEPS) return "I could not finish this.";
    const text = messages
      .filter((m) => m.role !== "assistant" && m.role !== "system")
      .map(plain)
      .join("\n");
    // a line that was read, with its number; that a search has shown it is not enough to work on
    const read = text
      .split("\n")
      .filter((l) => /^\s*\d+\| /.test(l))
      .join("\n");
    for (const f of plan.facts) if (read.includes(f.needs)) had.add(f);
    const habit = queues.find((q) => q.from <= had.size && q.calls.length > 0);
    if (habit) return [habit.calls.shift()!];
    // everything is looked at before the work starts, then what the step at hand takes
    const needs = at === 0 ? plan.facts : (plan.work[at]?.needs ?? []);
    const missing = needs.find((f) => !read.includes(f.needs));
    if (missing) {
      if (had.has(missing)) lost.push(missing.file);
      return [fetch(missing, messages)];
    }
    if (at < plan.work.length) return plan.work[at++].step;
    return "The change is made and the test ran.";
  };
  return { next, lost };
}
