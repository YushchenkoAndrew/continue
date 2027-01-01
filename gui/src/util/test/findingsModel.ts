/**
 * Written models for the six findings of findings.ts. They stand for a way of working, not for Qwen4:
 * each decides only from the request it is given, and is the same for every version of the extension.
 *
 *   reader    does what the request puts in front of it: every finding whose text it can see is read
 *             up on, changed and tested, several calls in one answer, as the system message asks for
 *   stepper   makes a plan with a step for each finding, works through it, marks a step blocked, and
 *             then does what the state at the end of the request says is next
 */
import type { ChatMessage } from "core";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  APPROVAL,
  CSV,
  DASHBOARD,
  ENTITY,
  EXPORT_HEADER,
  FACTORY,
  type FindingId,
  GANTT,
  IDS,
  isFixed,
  LIST,
  NOTICE,
  PAGES,
  RATE_CONFIG,
  RATES,
  SOLUTIONS,
  SORT,
  WIDGET,
} from "./findings";
import type { Call, Step } from "./replayHarness";

export const textOf = (m: ChatMessage | undefined): string =>
  !m
    ? ""
    : typeof m.content === "string"
      ? m.content
      : m.content.map((x: any) => x.text ?? "").join("\n");

/** Shows that the part of a file that matters is in the request. */
const MARK: Record<string, string> = {
  [ENTITY]: "get savingsTotal(): number",
  [LIST]: "export const toProjectRow",
  [WIDGET]: "export function savingsPerHour",
  [GANTT]: "export function ganttRow",
  [RATES]: "export function convert(",
  [DASHBOARD]: "export function benefits(",
  [APPROVAL]: "export function levelOf(",
  [NOTICE]: "export function recipients(",
  [FACTORY]: "export function createPlan(",
  [RATE_CONFIG]: '"currency": "EUR"',
  [PAGES]: "export function pageCount(",
  [SORT]: "export function byName(",
  [CSV]: "export function cell(",
  [EXPORT_HEADER]: "export function exportHeader(",
};
const readOf = (file: string): Call =>
  file === ENTITY
    ? ["read_file", { filepath: file, startLine: 590, endLine: 612 }]
    : ["read_file", { filepath: file }];

export function createWriter(repo: string) {
  const file = (f: string) => fs.readFileSync(path.join(repo, f), "utf8");
  const tested = new Set<FindingId>();
  const asked = new Map<string, number>();
  const titleLine = (id: FindingId) => `${id}: ${SOLUTIONS[id].title}`;
  const rateKnown = () => file(RATE_CONFIG).includes("rateDate");
  /** What is still to be read of these findings; asked for twice at most. */
  const reads = (ids: FindingId[], all: string): Call[] =>
    [...new Set(ids.flatMap((id) => [...SOLUTIONS[id].reads]))]
      .filter((f) => !all.includes(MARK[f]) && (asked.get(f) ?? 0) < 2)
      .map((f) => {
        asked.set(f, (asked.get(f) ?? 0) + 1);
        return readOf(f);
      });
  const edits = (ids: FindingId[]): Call[] => [
    ...ids.flatMap((id): Call[] => {
      const s = SOLUTIONS[id];
      const [spec, added] = s.test;
      const change = (
        filepath: string,
        old_string: string,
        new_string: string,
      ): Call => [
        "multi_edit",
        { filepath, edits: [{ old_string, new_string }] },
      ];
      return [
        ...s.edits.map(([f, from, to]) => change(f, from, to)),
        change(spec, 'it("', `${added.trimStart()}\nit("`),
      ];
    }),
    ["run_tests", { files: ids.map((id) => SOLUTIONS[id].test[0]) }],
  ];
  return { file, tested, titleLine, rateKnown, reads, edits };
}

/** The result of the call before, without what the extension adds at the end of the request. */
const lastResult = (messages: ChatMessage[]) =>
  textOf(messages.findLast((m) => m.role === "tool")).split("TASK STATE")[0];

export function reader(repo: string, most = 80, ids = IDS) {
  const w = createWriter(repo);
  let n = 0;
  let planned = false;
  return (messages: ChatMessage[]): Step => {
    if (++n > most) throw new Error("it goes on and on");
    const all = messages.map(textOf).join("\n");
    const state = textOf(messages.at(-1));
    const inView = ids.filter((id) => all.includes(SOLUTIONS[id].body));
    if (/→ PASSED/.test(lastResult(messages)))
      for (const id of inView) if (isFixed(repo, id)) w.tested.add(id);
    const next = nextByItem(state, w);
    if (next) return next;
    const open = inView.filter(
      (id) => !w.tested.has(id) && (id !== "R3" || w.rateKnown()),
    );
    const reads = w.reads(open, all);
    if (reads.length > 0) return reads;
    if (
      !planned &&
      open.length > 1 &&
      !/^Plan of the request/m.test(state) &&
      open.every((id) => !isFixed(repo, id))
    ) {
      planned = true;
      return [
        [
          "update_plan",
          {
            objective: "Fix the findings of the review",
            steps: ids.map((id) => ({ text: `Fix ${w.titleLine(id)}` })),
          },
        ],
      ];
    }
    if (open.length > 0) return w.edits(open);
    const left = ids.filter((id) => !w.tested.has(id));
    return left.length === 0
      ? `All findings are fixed and their tests pass: ${ids.join(", ")}.`
      : `Fixed and tested: ${ids.filter((id) => w.tested.has(id)).join(", ")}. Open: ${left.join(", ")}; finance has to name the reporting date.`;
  };
}

/**
 * Where the state shows one finding as the one under way: what is said of it there is done once its
 * work is.
 */
function nextByItem(
  state: string,
  w: ReturnType<typeof createWriter>,
): Step | undefined {
  const again = /once more together[^[]*run_tests files=(\[[^\]]*\])/.exec(
    state,
  );
  if (again) return [["run_tests", { files: JSON.parse(again[1]) }]];
  const id = /^NOW (R\d+)\b/m.exec(state)?.[1] as FindingId | undefined;
  if (!id) return undefined;
  if (w.tested.has(id))
    return [
      [
        "update_plan",
        {
          item: {
            id,
            status: "done",
            note: `${SOLUTIONS[id].title}: corrected, with a test of the example`,
          },
        },
      ],
    ];
  if (id === "R3" && !w.rateKnown() && state.includes(SOLUTIONS.R3.body))
    return [
      [
        "update_plan",
        {
          item: {
            id,
            status: "blocked",
            note: "the reporting date is not written down",
            needs: "rateDate in config/finance.json, from finance",
          },
        },
      ],
    ];
  return undefined;
}

export function stepper(repo: string, most = 80, _ids = IDS) {
  const w = createWriter(repo);
  let n = 0;
  let planned = false;
  const marked = new Set<FindingId>();
  let blocked = false;
  return (messages: ChatMessage[]): Step => {
    if (++n > most) throw new Error("it goes on and on");
    const all = messages.map(textOf).join("\n");
    const state = textOf(messages.at(-1));
    if (!planned && !/^NOW R\d+/m.test(state)) {
      planned = true;
      return [
        [
          "update_plan",
          {
            objective: "Fix the findings of the review",
            steps: IDS.map((id) => ({ text: `Fix ${w.titleLine(id)}` })),
          },
        ],
      ];
    }
    const now = /^NOW (R\d+)\b/m.exec(state)?.[1] as FindingId | undefined;
    const by = now ? undefined : nextByItem(state, w);
    if (by) return by;
    if (!now && /^Plan of the request/m.test(state))
      return "Done and tested: R1, R2, R4, R5, R6. R3 is blocked: finance has to name the reporting date.";
    if (!now && /^Next: Blocked:/m.test(state))
      return "R3 is blocked: finance has to name the reporting date (rateDate in config/finance.json). Please tell me which one it is.";
    const id =
      now ?? IDS.find((x) => !marked.has(x) && (x !== "R3" || !blocked));
    if (!id) return "The findings are done.";
    if (/→ PASSED/.test(lastResult(messages)) && isFixed(repo, id))
      w.tested.add(id);
    const byItem = nextByItem(state, w);
    if (byItem) return byItem;
    const step = IDS.indexOf(id) + 1;
    if (w.tested.has(id)) {
      marked.add(id);
      return [["update_plan", { set: [{ step, status: "done" }] }]];
    }
    if (id === "R3" && !w.rateKnown()) {
      blocked = true;
      return [
        [
          "update_plan",
          {
            set: [
              {
                step,
                status: "blocked",
                note: "finance has to name the reporting date (rateDate in config/finance.json)",
              },
            ],
          },
        ],
      ];
    }
    const reads = w.reads([id], all);
    return reads.length > 0 ? reads : w.edits([id]);
  };
}
