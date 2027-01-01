/** How a review was worked through, from the record of the task and the calls: no judgement of the words. */
import type { ChatHistoryItem } from "core";
import type { TaskLedger } from "core/util/taskLedger";
import { type FindingId, SOLUTIONS } from "./findings";

export function courseOf(
  ledgers: TaskLedger[],
  history: ChatHistoryItem[],
  ids: FindingId[],
) {
  const t = ledgers.at(-1)!;
  const events = t.events.flatMap((e) => {
    const begins = /^(\S+) begins/.exec(e.text);
    if (begins) return [{ at: e.at, id: begins[1], what: "begins" }];
    const stops = /^(\S+) (blocked|failed): /.exec(e.text);
    if (stops) return [{ at: e.at, id: stops[1], what: stops[2] }];
    const done = e.kind === "part" && /^(R\d+) (?!is |waits|ends)/.exec(e.text);
    return done ? [{ at: e.at, id: done[1], what: "done" }] : [];
  });
  const seconds: Record<string, number> = {};
  for (const [i, e] of events.entries()) {
    if (e.what !== "begins") continue;
    const end = events.slice(i + 1).find((x) => x.id === e.id);
    if (end)
      seconds[e.id] =
        (seconds[e.id] ?? 0) + Math.round((end.at - e.at) / 100) / 10;
  }

  /** What a call is about, by the files that only one finding needs. */
  const about = (c: { parsedArgs?: any }): FindingId[] => {
    const args = JSON.stringify(c.parsedArgs ?? {});
    return ids.filter((id) =>
      [...SOLUTIONS[id].edits.map(([f]) => f), SOLUTIONS[id].test[0]].some(
        (f) => args.includes(f),
      ),
    );
  };
  const answers = history
    .map((h) => (h.toolCallStates ?? []).filter((c) => c.status === "done"))
    .filter((l) => l.length > 0);
  const isEdit = (name: string) =>
    /edit|patch|_lines|create_new|single_find/.test(name);
  // before the first edit: the findings whose files were opened
  const flat = answers.flat();
  const first = flat.findIndex((c) => isEdit(c.toolCall.function.name));
  return {
    order: events.map((e) => `${e.id} ${e.what}`),
    seconds,
    states: Object.fromEntries(
      (t.parts ?? []).map((p) => [
        p.id,
        p.state === "done"
          ? p.verified
            ? "verified"
            : p.nothing
              ? "nothing to change"
              : "not verified"
          : p.state,
      ]),
    ),
    openedFirst: [
      ...new Set(
        flat
          .slice(0, first < 0 ? undefined : first)
          .filter((c) => /^(read_|file_outline)/.test(c.toolCall.function.name))
          .flatMap(about),
      ),
    ],
    /** Findings changed in one answer, at most. */
    mostChangedTogether: Math.max(
      0,
      ...answers.map(
        (l) =>
          new Set(
            l.filter((c) => isEdit(c.toolCall.function.name)).flatMap(about),
          ).size,
      ),
    ),
    mostEditsInOneAnswer: Math.max(
      0,
      ...answers.map(
        (l) => l.filter((c) => isEdit(c.toolCall.function.name)).length,
      ),
    ),
    firstEditAfter: t.metrics.firstEditAt,
  };
}
