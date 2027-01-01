import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "core";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "findings-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import { walkDirCache } from "core/indexing/walkDir";
import { forgetIndexes } from "core/tools/projectIndex/projectIndex";
import { partOf } from "core/util/taskParts";
import {
  ALL_IDS,
  APPROVAL,
  DASHBOARD,
  ENTITY,
  FACTORY,
  fixed,
  IDS,
  isFixed,
  NOTICE,
  RATE_CONFIG,
  RATES,
  REVIEW,
  SOLUTIONS,
  specOf,
  writeFinance,
} from "../../util/test/findings";
import { reader, textOf } from "../../util/test/findingsModel";
import {
  type Call,
  createReplay,
  type Step,
} from "../../util/test/replayHarness";
import { answerAgentQuestion } from "./answerAgentQuestion";
import { cancelStream } from "./cancelStream";
import { cancelToolCall } from "../slices/sessionSlice";

/**
 * A review with six findings, worked through one at a time (Phase 10). Everything is real but the model:
 * files, edits, a test runner, the task on the disk. The model is written; that the plan holds against a
 * real one is for findings.live.test.ts.
 */
const { repo, git, world, start, restart, reset } = createReplay(tmp);
const NODE_MODULES = path.resolve("node_modules");

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "replay");
  reset();
  forgetIndexes();
  walkDirCache.invalidate();
  writeFinance(repo, NODE_MODULES);
  git("add", "-A");
  git("commit", "-q", "-m", "feat: finance");
  world.realTests = true;
  world.start = true;
  world.contextLength = 98_304;
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

type Session = ReturnType<typeof start>;
const calls = (s: Session) =>
  s.session().history.flatMap((h) => h.toolCallStates ?? []);
const states = (s: Session) =>
  s.ledger().parts!.map((p) => `${p.id} ${p.state}`);
/** What happened to the list, in its order. */
const course = (s: Session) =>
  s.ledger().events.flatMap((e) => {
    const begins = /^(\S+) begins/.exec(e.text);
    const ends = /^(R\d|#\d) (blocked|failed): /.exec(e.text);
    if (begins) return [`${begins[1]} begins`];
    if (ends) return [`${ends[1]} ${ends[2]}`];
    const done = e.kind === "part" && /^(R\d|#\d) (?!is |waits)/.exec(e.text);
    return done ? [`${done[1]} done`] : [];
  });
const answersWith = (s: Session, tool: RegExp) =>
  s
    .session()
    .history.map((h) =>
      (h.toolCallStates ?? []).filter((c) =>
        tool.test(c.toolCall.function.name),
      ),
    )
    .filter((c) => c.length > 0);
const now = (messages: ChatMessage[]) =>
  /^NOW (\S+)/m.exec(textOf(messages.at(-1)))?.[1];
const edit = (file: string, old_string: string, new_string: string): Call => [
  "multi_edit",
  { filepath: file, edits: [{ old_string, new_string }] },
];
const fix = (id: "R1" | "R2" | "R4" | "R5" | "R6"): Call[] => [
  ...SOLUTIONS[id].edits.map(([f, a, b]) => edit(f, a, b)),
  edit(
    SOLUTIONS[id].test[0],
    'it("',
    `${SOLUTIONS[id].test[1].trimStart()}\nit("`,
  ),
  ["run_tests", { files: [SOLUTIONS[id].test[0]] }],
];
const close = (id: string, status = "done", more = {}): Call => [
  "update_plan",
  { item: { id, status, note: `${id}: cause and change`, ...more } },
];
/** Fixes what is under way, all in one answer. */
const worker = (
  special: (
    id: string | undefined,
    state: string,
    n: number,
  ) => Step | undefined,
) => {
  let n = 0;
  return (messages: ChatMessage[]): Step => {
    if (++n > 60) throw new Error("it goes on and on");
    const state = textOf(messages.at(-1));
    const id = now(messages) as any;
    const own = special(id, state, n);
    if (own) return own;
    const again = /once more together[^[]*run_tests files=(\[[^\]]*\])/.exec(
      state,
    );
    if (again) return [["run_tests", { files: JSON.parse(again[1]) }]];
    if (!id) return "Report: R1, R2, R3, R4, R5 and R6 as listed.";
    return id === "R3"
      ? [close("R3", "blocked", { needs: "the reporting date" })]
      : [...fix(id), close(id)];
  };
};

it("the ten findings are true of the project, and each has its own solution", () => {
  expect(fixed(repo, ALL_IDS)).toEqual([]);
  const at = (f: string) => path.join(repo, f);
  for (const id of ALL_IDS) {
    for (const [f, from, to] of SOLUTIONS[id].edits) {
      const text = fs.readFileSync(at(f), "utf8");
      expect(text.split(from).length, `${id} in ${f}`).toBe(2);
      fs.writeFileSync(
        at(f),
        text.replace(from, () => to),
      );
    }
    const [spec, added] = SOLUTIONS[id].test;
    fs.appendFileSync(at(spec), added);
  }
  expect(fixed(repo, ALL_IDS)).toEqual(ALL_IDS);
  execFileSync("npx", ["vitest", "run"], {
    cwd: repo,
    env: { ...process.env, NODE_ENV: "test", CI: "1" },
  });
});

describe("a review with six findings", () => {
  it("is worked through one at a time; the blocked one is revisited when its answer is there", async () => {
    const s = start("one");
    await s.say(REVIEW, reader(repo));
    // the plan is there before the model has said a word, and without asking it
    const first = s.session().history.find((h) => h.toolCallStates?.length)!;
    expect(first.toolCallStates![0].output![0].content).toMatch(
      /^Plan: 6 tasks, one at a time\n- R1 \[Blocking\].*\n(.*\n)*Order: R1 → R2 → R3 → R4 → R5 → R6/,
    );
    expect(course(s)).toEqual([
      "R1 begins",
      "R1 done",
      "R2 begins",
      "R2 done",
      "R3 begins",
      "R3 blocked",
      "R4 begins",
      "R4 done",
      "R5 begins",
      "R5 done",
      "R6 begins",
      "R6 done",
    ]);
    expect(s.ledger().status).toBe("blocked");
    expect(IDS.filter((id) => isFixed(repo, id))).toEqual([
      "R1",
      "R2",
      "R4",
      "R5",
      "R6",
    ]);

    // nothing of a later finding is looked at before its turn, no answer changes two of them
    const list = calls(s);
    const starts = (id: string) =>
      list.findIndex((c) =>
        SOLUTIONS[id as "R1"].reads.some((f) =>
          JSON.stringify(c.parsedArgs).includes(f),
        ),
      );
    const closes = (id: string) =>
      list.findIndex(
        (c) => c.parsedArgs?.item?.id === id && c.status === "done",
      );
    for (const [a, b] of [
      ["R1", "R2"],
      ["R2", "R3"],
      ["R3", "R4"],
      ["R4", "R5"],
      ["R5", "R6"],
    ])
      expect(starts(b), `${b} after ${a}`).toBeGreaterThan(closes(a));
    for (const answer of answersWith(s, /edit/))
      expect(
        new Set(
          answer.map(
            (c) => s.ledger().changes.find((x) => x.op === c.toolCallId)?.part,
          ),
        ).size,
      ).toBe(1);

    // the model never had two of them in view, and each with every word
    for (const b of s.bodies) {
      const all = JSON.stringify(b.messages);
      expect(
        IDS.filter((id) => all.includes(SOLUTIONS[id].body)).length,
      ).toBeLessThan(2);
    }
    for (const id of IDS)
      expect(
        s.requests.some((r) => r.includes(SOLUTIONS[id].body)),
        id,
      ).toBe(true);

    // each has its own changes and its own passing run
    for (const id of ["R1", "R2", "R4", "R5", "R6"] as const) {
      const p = partOf(s.ledger(), id)!;
      expect(p).toMatchObject({ state: "done", verified: true });
      expect(p.handoff!.changed.map((c) => c.file).sort()).toEqual(
        [
          ...new Set([
            ...SOLUTIONS[id].edits.map(([f]) => f),
            SOLUTIONS[id].test[0],
          ]),
        ].sort(),
      );
    }
    expect(partOf(s.ledger(), "R3")!.blocker).toMatchObject({
      why: "the reporting date is not written down",
      needs: "rateDate in config/finance.json, from finance",
    });
    // once more all together at the end
    expect(
      list.filter((c) => c.toolCall.function.name === "run_tests"),
    ).toHaveLength(6);

    // the user gives what was missing
    fs.writeFileSync(
      path.join(repo, RATE_CONFIG),
      '{ "currency": "EUR", "rateDate": "2026-12-31" }\n',
    );
    const before = calls(s).length;
    await s.say("The reporting date is in the config now, go on", reader(repo));
    expect(course(s).slice(-2)).toEqual(["R3 begins", "R3 done"]);
    expect(s.ledger().status).toBe("completed");
    // only what R3 needs, nothing of the others once more
    const later = calls(s)
      .slice(before)
      .map((c) => JSON.stringify(c.parsedArgs));
    for (const f of [RATES, APPROVAL, NOTICE, FACTORY])
      expect(
        later.some((a) => a.includes(`"filepath":"${f}"`)),
        f,
      ).toBe(false);
    expect(fixed(repo)).toEqual(IDS);
  });

  it("a finished one leaves the conversation, its record stays", async () => {
    const s = start("one");
    await s.say(REVIEW, reader(repo));
    expect(s.ledger().metrics.compactions).toBeGreaterThan(3);
    // no model is asked to summarise
    expect(world.compactions).toEqual([]);
    const at = s.requests.findIndex((r) => /^NOW R4/m.test(r));
    const body = JSON.stringify(s.bodies[at].messages);
    expect(body).not.toContain("get savingsTotal(): number");
    expect(body).not.toContain("export function convert(");
    expect(s.requests[at]).toContain("- done: R1, R2");
    expect(s.requests[at]).toContain(
      "- R3 blocked: the reporting date is not written down",
    );
  });

  it("goes on in another conversation after a restart, with what is done left alone", async () => {
    const one = start("one");
    const script = reader(repo);
    let stop = false;
    await one.say(REVIEW, (m) => {
      // the window closes after the edit for R4, before its tests
      if (stop) return "I have to stop here?";
      const step = script(m);
      if (
        now(m) === "R4" &&
        Array.isArray(step) &&
        step.some(([n]) => n === "multi_edit")
      ) {
        stop = true;
        return step.filter(([n]) => n === "multi_edit");
      }
      return step;
    });
    expect(states(one)).toEqual([
      "R1 done",
      "R2 done",
      "R3 blocked",
      "R4 active",
      "R5 open",
      "R6 open",
    ]);
    const edits = () => world.executed.filter(([n]) => n === "edit").length;
    const before = edits();
    restart("one");
    const two = start("two");
    let first = "";
    const again = reader(repo);
    await two.say("continue", (m) => {
      first ||= textOf(m.at(-1));
      // what a model sees: R4 is changed already, only its tests are missing
      if (
        now(m) === "R4" &&
        isFixed(repo, "R4") &&
        !/verified|Its tests pass|tests pass:/.test(
          textOf(m.at(-1)).split("Next:")[1],
        )
      )
        return [["run_tests", { files: [specOf(APPROVAL)] }]];
      return again(m);
    });
    expect(first).toContain("- done: R1, R2");
    expect(first).toMatch(/^NOW R4 /m);
    expect(first).toContain(SOLUTIONS.R4.body);
    expect(first).toMatch(
      new RegExp(`interrupted \\(verifying\\).*${APPROVAL}`),
    );
    // every word of the message was on the disk
    expect(two.ledger().request).toBe(REVIEW);
    expect(states(two)).toEqual([
      "R1 done",
      "R2 done",
      "R3 blocked",
      "R4 done",
      "R5 done",
      "R6 done",
    ]);
    // R5 and R6: two files each; R4 is not changed a second time
    expect(edits() - before).toBe(4);
    expect(IDS.filter((id) => isFixed(repo, id))).toEqual([
      "R1",
      "R2",
      "R4",
      "R5",
      "R6",
    ]);
  });

  it("what is needed for one can be changed, closed and followed by the next in few answers", async () => {
    const s = start("one");
    const n = await s.say(
      REVIEW,
      worker(() => undefined),
    );
    // one answer for each, and the report after the run of all of them
    expect(n).toBeLessThanOrEqual(8);
    expect(IDS.filter((id) => isFixed(repo, id))).toEqual([
      "R1",
      "R2",
      "R4",
      "R5",
      "R6",
    ]);
    for (const c of s.ledger().changes)
      expect(
        SOLUTIONS[c.part as "R1"].edits.some(([f]) => f === c.files[0]) ||
          SOLUTIONS[c.part as "R1"].test[0] === c.files[0],
      ).toBe(true);
  });

  it("a model that reaches for all of them at once is held to the one under way", async () => {
    const s = start("one");
    await s.say(
      REVIEW,
      worker((id, _, n) =>
        n === 1
          ? [RATES, DASHBOARD, APPROVAL, NOTICE].map((filepath): Call => [
              "read_file",
              { filepath },
            ])
          : n === 2
            ? [edit(RATES, "Math.round(rate * 100) / 100", "rate"), close("R4")]
            : undefined,
      ),
    );
    const refused = calls(s)
      .filter((c) => c.status === "errored")
      .map((c) => String(c.output?.[0].content));
    expect(refused.filter((r) => r.includes("Not read: "))).toHaveLength(4);
    expect(refused.find((r) => r.includes("Not changed: "))).toContain(
      `${RATES} is what R2 is about`,
    );
    expect(refused.join("\n")).toContain("R4 is not under way, R1 is");
    expect(
      world.executed.filter(
        ([n, a]) => n === "read_file" && a.filepath === DASHBOARD,
      ).length,
    ).toBeLessThan(2);
    expect(course(s)[0]).toBe("R1 begins");
    expect(IDS.filter((id) => isFixed(repo, id))).toEqual([
      "R1",
      "R2",
      "R4",
      "R5",
      "R6",
    ]);
  });

  it("a file of another one that this one really needs is changed when it is asked for again", async () => {
    const s = start("one");
    let twice = 0;
    await s.say(
      REVIEW,
      worker((id) => {
        if (id !== "R2" || twice > 1) return undefined;
        twice++;
        return [edit(APPROVAL, "/** The highest level", "/** The top level")];
      }),
    );
    const c = s.ledger().changes.find((x) => x.files[0] === APPROVAL)!;
    // and it is recorded as a change for R2
    expect(c.part).toBe("R2");
    expect(states(s)).toContain("R4 done");
  });
});

describe("what does not go as planned", () => {
  it("a question of one does not hold up the others; it is asked at the end, once", async () => {
    const s = start("one");
    await s.say(
      REVIEW,
      worker((id, state) =>
        id === "R2" && !state.includes("The user: half up")
          ? [
              [
                "ask_user",
                {
                  questions: [
                    {
                      question: "How are halves rounded?",
                      options: ["half up", "to even"],
                    },
                  ],
                },
              ],
            ]
          : undefined,
      ),
    );
    expect(states(s)).toEqual([
      "R1 done",
      "R2 blocked",
      "R3 blocked",
      "R4 done",
      "R5 done",
      "R6 done",
    ]);
    // the extension asks, no answer of the model is needed for it
    const card = calls(s).at(-1)!;
    expect(card).toMatchObject({
      status: "calling",
      parsedArgs: {
        questions: [
          {
            question: "R2: How are halves rounded?",
            options: ["half up", "to even"],
          },
        ],
      },
    });
    expect(s.session().isStreaming).toBe(false);
    await s.store.dispatch(
      answerAgentQuestion({
        toolCallId: card.toolCallId,
        answers: ["half up"],
      }) as any,
    );
    await vi.waitFor(
      () => expect(partOf(s.ledger(), "R2")!.state).toBe("done"),
      20_000,
    );
    await vi.waitFor(() => expect(s.session().isStreaming).toBe(false), 20_000);
    expect(partOf(s.ledger(), "R2")!.said).toEqual([
      "How are halves rounded? The user: half up",
    ]);
    expect(
      calls(s).filter((c) => c.toolCall.function.name === "ask_user"),
    ).toHaveLength(2);
    expect(isFixed(repo, "R2")).toBe(true);
  });

  it("the note that one is done is written by the extension when the model forgets it", async () => {
    const s = start("one");
    const n = await s.say(
      REVIEW,
      worker((id, state) =>
        id && id !== "R3"
          ? /its tests pass/.test(state)
            ? `${id} is fixed: the cause was in the code, and its test passes.`
            : fix(id as "R1")
          : undefined,
      ),
    );
    expect(n).toBeLessThan(16);
    expect(states(s)).toEqual([
      "R1 done",
      "R2 done",
      "R3 blocked",
      "R4 done",
      "R5 done",
      "R6 done",
    ]);
    expect(partOf(s.ledger(), "R1")!.note).toContain(
      "the cause was in the code",
    );
    // its words stay in the chat
    expect(
      s
        .session()
        .history.some((h) =>
          String(h.message.content).startsWith("R1 is fixed"),
        ),
    ).toBe(true);
  });

  it("a test that fails keeps its task open until it passes", async () => {
    const s = start("one");
    let wrong = true;
    await s.say(
      REVIEW,
      worker((id, state) => {
        if (id !== "R2") return undefined;
        if (wrong) {
          wrong = false;
          return [
            edit(RATES, "Math.round(rate * 100) / 100", "Math.floor(rate)"),
            edit(
              ...([
                specOf(RATES),
                'it("',
                `${SOLUTIONS.R2.test[1].trimStart()}\nit("`,
              ] as const),
            ),
            ["run_tests", { files: [specOf(RATES)] }],
            close("R2"),
          ];
        }
        if (/did not pass/.test(state))
          return [
            edit(RATES, "Math.floor(rate)", "rate"),
            ["run_tests", { files: [specOf(RATES)] }],
            close("R2"),
          ];
        return undefined;
      }),
    );
    const r2 = calls(s).filter((c) => c.parsedArgs?.item?.id === "R2");
    expect(r2.map((c) => c.status)).toEqual(["errored", "done"]);
    expect(String(r2[0].output![0].content)).toContain("R2 is not done");
    expect(partOf(s.ledger(), "R2")).toMatchObject({
      state: "done",
      verified: true,
    });
    // R3 did not begin before that
    expect(course(s).slice(2, 5)).toEqual([
      "R2 begins",
      "R2 done",
      "R3 begins",
    ]);
  });

  it("one that goes round in circles is given up, and the others are done", async () => {
    const s = start("one");
    await s.say(
      REVIEW,
      worker((id) =>
        id === "R2"
          ? [["read_file", { filepath: RATES, startLine: 1, endLine: 20 }]]
          : undefined,
      ),
    );
    expect(states(s)).toEqual([
      "R1 done",
      "R2 failed",
      "R3 blocked",
      "R4 done",
      "R5 done",
      "R6 done",
    ]);
    expect(partOf(s.ledger(), "R2")!.blocker!.why).toContain(
      "brought nothing new",
    );
    expect(IDS.filter((id) => isFixed(repo, id))).toEqual([
      "R1",
      "R4",
      "R5",
      "R6",
    ]);
  }, 120_000);

  it("a refused test run is not asked for again, and is not called verified", async () => {
    world.policies.run_tests = "allowedWithPermission";
    const s = start("one");
    const script = worker((id, state) =>
      id === "R1" && isFixed(repo, "R1")
        ? /run_tests/.test(state.split("Next:")[1] ?? "")
          ? [["run_tests", { files: [specOf(ENTITY)] }]]
          : [close("R1")]
        : id && id !== "R1"
          ? "That is enough for now?"
          : fix("R1").slice(0, -1),
    );
    await s.say(REVIEW, script);
    // approvals are as before: nothing runs before the user has said yes
    const card = calls(s).at(-1)!;
    expect(card).toMatchObject({
      status: "generated",
      toolCall: { function: { name: "run_tests" } },
    });
    expect(world.executed.some(([n]) => n === "run_tests")).toBe(false);
    s.store.dispatch(cancelToolCall({ toolCallId: card.toolCallId }));
    await s.say("continue", script);
    expect(partOf(s.ledger(), "R1")).toMatchObject({
      state: "done",
      verified: false,
      unverified: "the user refused the test run",
    });
    expect(
      calls(s).filter((c) => c.toolCall.function.name === "run_tests"),
    ).toHaveLength(1);
  });

  it("Stop ends the work where it is; it goes on with the same one", async () => {
    const s = start("one");
    let stopped = false;
    world.delay = async (name) => {
      if (
        name !== "run_tests" ||
        now([{ role: "user", content: s.requests.at(-1)! }]) !== "R2" ||
        stopped
      )
        return;
      stopped = true;
      void s.store.dispatch(cancelStream() as any);
      await new Promise((r) => setTimeout(r, 50));
    };
    await s.say(
      REVIEW,
      worker(() => undefined),
    );
    expect(stopped).toBe(true);
    expect(states(s).slice(0, 3)).toEqual(["R1 done", "R2 active", "R3 open"]);
    const n = calls(s).length;
    await s.say(
      "continue",
      worker((id, state) =>
        id === "R2" && isFixed(repo, "R2")
          ? [["run_tests", { files: [specOf(RATES)] }], close("R2")]
          : undefined,
      ),
    );
    expect(calls(s)[n].toolCall.function.name).toBe("run_tests");
    expect(states(s)).toEqual([
      "R1 done",
      "R2 done",
      "R3 blocked",
      "R4 done",
      "R5 done",
      "R6 done",
    ]);
  });

  it.each([
    ["in the same conversation", false],
    ["after a restart", true],
  ])(
    "edits that a stop cut off are looked up in the files, not taken for done or for open: %s",
    async (_, closed) => {
      const one = start("one");
      const asked = one.say(
        REVIEW,
        worker(() => undefined),
      );
      const applying = () =>
        calls(one).some(
          (c) =>
            c.status === "calling" &&
            c.toolCall.function.name === "multi_edit" &&
            c.parsedArgs.filepath === APPROVAL,
        );
      await vi.waitFor(() => expect(applying()).toBe(true), {
        timeout: 40_000,
        interval: 1,
      });
      await one.store.dispatch(cancelStream() as any);
      await asked;
      // nobody will ever say what became of them
      expect(one.ledger().changes.at(-1)!.state).toBe("pending");
      const there = isFixed(repo, "R4");
      const edits = () =>
        world.executed.filter(
          ([n, a]) => n === "edit" && String(a.filepath).includes("approval"),
        ).length;
      const before = edits();
      if (closed) restart("one");
      const s = closed ? start("two") : one;
      await s.say(
        "continue",
        worker((id, state) =>
          id === "R4" && isFixed(repo, "R4")
            ? /run_tests/.test(state.split("Next:")[1] ?? "")
              ? [["run_tests", { files: [specOf(APPROVAL)] }], close("R4")]
              : [["read_file", { filepath: APPROVAL }]]
            : undefined,
        ),
      );
      expect(states(s)).toEqual([
        "R1 done",
        "R2 done",
        "R3 blocked",
        "R4 done",
        "R5 done",
        "R6 done",
      ]);
      expect(partOf(s.ledger(), "R4")!.verified).toBe(true);
      expect(s.ledger().changes.some((c) => c.state === "pending")).toBe(false);
      // applied before the stop: not a second time
      if (there) expect(edits() - before).toBe(2); // those of R5
    },
    120_000,
  );

  it("a report that leaves one out, or calls everything fixed, is written again", async () => {
    const s = start("one");
    let reports = 0;
    await s.say(
      REVIEW,
      worker((id, state) =>
        id || /once more together/.test(state)
          ? undefined
          : ++reports === 1
            ? "All findings are fixed."
            : "Fixed: R1, R2, R4, R5, R6. R3 is blocked: the reporting date is missing.",
      ),
    );
    expect(reports).toBe(2);
    expect(s.requests.join("\n")).toContain("Not all is done: R3 (blocked)");
    expect(String(s.session().history.at(-1)!.message.content)).toContain(
      "R3 is blocked",
    );
  });

  it("more findings in between are added; what is done stays done", async () => {
    const s = start("one");
    await s.say(
      REVIEW,
      worker((id) => (id === "R4" ? "Shall I go on?" : undefined)),
    );
    expect(states(s).slice(0, 4)).toEqual([
      "R1 done",
      "R2 done",
      "R3 blocked",
      "R4 active",
    ]);
    await s.say(
      "R7. [Blocking] The dashboard has no test for an empty list\nR8. [Low] The comment of the factory is wrong, after R7",
      worker((id) =>
        id === "R7" || id === "R8"
          ? [close(id, "not_needed"), ["read_file", { filepath: DASHBOARD }]]
          : undefined,
      ),
    );
    const t = s.ledger();
    expect(t.parts!.map((p) => p.id).join()).toBe("R1,R2,R3,R4,R5,R6,R7,R8");
    expect(states(s).slice(0, 6)).toEqual([
      "R1 done",
      "R2 done",
      "R3 blocked",
      "R4 done",
      "R5 done",
      "R6 done",
    ]);
    expect(states(s).slice(6)).toEqual(["R7 done", "R8 done"]);
    expect(t.parts!.at(-1)!.nothing).toBe(true);
  });

  it("a request with one task is as it was", async () => {
    const s = start("one");
    await s.say(
      "Fix the rounding of the rate in src/v1/currency/rate.service.ts",
      [[fix("R2")[0]], "Changed."],
    );
    expect(s.ledger().parts).toBeUndefined();
    expect(s.requests.join("\n")).not.toContain("Plan of the request");
    expect(
      execFileSync("git", ["diff", "--name-only"], { cwd: repo })
        .toString()
        .trim(),
    ).toBe(RATES);
  });
});
