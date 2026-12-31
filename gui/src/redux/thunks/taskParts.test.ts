import type { ChatMessage } from "core";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "parts-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import { taskReport } from "../../util/taskExecution";
import { createReplay, Step } from "../../util/test/replayHarness";

/**
 * A migration of five packages in one task: parts, handoffs, a fresh conversation between two parts,
 * a failing test and a restart. The model is a script that knows only what is in the request: it
 * decides from the state at its end. That shows that the state is enough to go on, not that a real
 * model uses it well.
 */
const { repo, git, world, start, restart, reset } = createReplay(tmp);
const PACKAGES = ["auth", "billing", "catalog", "orders", "users"];
const file = (p: string) => `packages/${p}/src/${p}.service.ts`;
const spec = (p: string) => `packages/${p}/test/${p}.spec.ts`;

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "replay");
  reset();
  writePackages();
});
function writePackages() {
  for (const p of PACKAGES) {
    fs.mkdirSync(path.join(repo, `packages/${p}/src`), { recursive: true });
    fs.mkdirSync(path.join(repo, `packages/${p}/test`), { recursive: true });
    fs.writeFileSync(
      path.join(repo, file(p)),
      [
        `export class ${p}Service {`,
        ...Array.from({ length: 48 }, (_, i) => [
          `  // ${p} rule ${i}: values of kind ${i} are rounded before they are added to the sum`,
          `  ${p}Rule${i}(value: number) { return Math.round(value * ${i}) / ${i + 1}; }`,
        ]).flat(),
        `  show(value: number) { return legacyFormat(value, "${p}"); }`,
        "}",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(repo, spec(p)),
      `it("${p} formats", () => {});\n`,
    );
  }
  git("add", "-A");
  git("commit", "-q", "-m", "feat: packages");
}
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const REQUEST = `Migrate the packages ${PACKAGES.join(", ")} from legacyFormat to formatValue and run the tests of each.`;
const migrated = (p: string) =>
  fs.readFileSync(path.join(repo, file(p)), "utf8").includes("formatValue(");

function model(withParts: boolean) {
  let failedOnce = false;
  world.testResult = () => {
    const last = world.executed.filter(([n]) => n === "run_tests").at(-1);
    const p = PACKAGES.find((x) => String(last?.[1].files).includes(x))!;
    if (p === "billing" && !failedOnce) {
      failedOnce = true;
      return "Tests: 1 failed, 1 total";
    }
    return migrated(p)
      ? "Tests: 1 passed, 1 total"
      : "Tests: 1 failed, 1 total";
  };
  const text = (m: ChatMessage) =>
    typeof m.content === "string"
      ? m.content
      : m.content.map((x: any) => x.text ?? "").join("\n");
  const steps = (p: string) => [
    { text: `Change ${file(p)}` },
    { text: `Run the tests of ${p}` },
  ];
  /** Where it stands in a package, as one can tell from the request. */
  let n = 0;
  const decided = (step: Step): Step => {
    if (++n > 60) throw new Error("it goes on and on");
    return step;
  };
  return (messages: ChatMessage[]): Step => decided(decide(messages));
  function decide(messages: ChatMessage[]): Step {
    const all = messages.map(text).join("\n");
    const state = text(messages.at(-1)!);
    if (!all.includes("Progress: ") && !state.includes("Parts of the task"))
      return [
        [
          "update_plan",
          withParts
            ? {
                objective: REQUEST,
                parts: PACKAGES.map(
                  (p) => `Migrate ${p} :: done when its tests pass`,
                ),
                steps: steps("auth"),
              }
            : { objective: REQUEST, steps: PACKAGES.flatMap(steps) },
        ],
      ];
    const at = withParts
      ? /P\d+ NOW: Migrate (\w+)/.exec(state)?.[1]
      : PACKAGES.find((p) => !doneFlat.has(p));
    if (!at) return "All five packages are migrated and their tests pass.";
    if (withParts && /Send its steps with update_plan/.test(state))
      return [["update_plan", { steps: steps(at) }]];
    const mine = PACKAGES.indexOf(at) * (withParts ? 0 : 2);
    const last = messages.findLast((m) => m.role === "tool");
    const result = last ? text(last).split("\n\nSystem note (not")[0] : "";
    if (result.includes("npx jest") && result.includes("PASSED")) {
      doneFlat.add(at);
      return [
        [
          "update_plan",
          {
            set: [
              { step: mine + 1, status: "done" },
              { step: mine + 2, status: "done" },
            ],
          },
        ],
      ];
    }
    if (result.includes("npx jest"))
      return [["run_tests", { files: [spec(at)] }]];
    if (migrated(at)) return [["run_tests", { files: [spec(at)] }]];
    if (!all.includes(`return legacyFormat(value, "${at}")`))
      return [["read_file", { filepath: file(at) }]];
    return [
      [
        "multi_edit",
        {
          filepath: file(at),
          edits: [
            {
              old_string: `legacyFormat(value, "${at}")`,
              new_string: `formatValue(value, "${at}")`,
            },
          ],
        },
      ],
    ];
  }
}
let doneFlat = new Set<string>();
beforeEach(() => (doneFlat = new Set()));

const count = (name: string) =>
  world.executed.filter(([n]) => n === name).length;
const tokens = (s: string) => Math.round(s.length / 3.5);
const sizes = (bodies: { messages: unknown }[]) =>
  bodies.map((b) => tokens(JSON.stringify(b.messages)));

describe("a task in five parts", () => {
  it("is done part by part, each verified, nothing twice, with a fresh conversation in between", async () => {
    world.contextLength = 32_768;
    const one = start("one");
    await one.say(REQUEST, model(true));
    const t = one.ledger();
    expect(t.parts!.map((p) => p.state)).toEqual(Array(5).fill("done"));
    expect(PACKAGES.every(migrated)).toBe(true);
    expect(count("read_file")).toBe(5);
    expect(count("edit")).toBe(5);
    // one more for the one that failed
    expect(count("run_tests")).toBe(6);
    expect(t.status).toBe("completed");
    expect(t.metrics.compactions).toBeGreaterThan(0);
    // written from what was recorded, no model was asked
    expect(world.compactions).toEqual([]);
    expect(t.parts![1].handoff!.checks.at(-1)!.outcome).toBe("PASSED");
    expect(taskReport("one")).toContain("P5 [done] Migrate users");
    const parts = sizes(one.bodies);

    // the same script with one plan for all of it: as many reads and edits, a growing conversation
    reset();
    writePackages();
    doneFlat = new Set();
    world.contextLength = 32_768;
    const flat = start("two");
    await flat.say(REQUEST, model(false));
    expect(PACKAGES.every(migrated)).toBe(true);
    const whole = sizes(flat.bodies);
    const sum = (x: number[]) => x.reduce((a, b) => a + b, 0);
    if (process.env.SHOW)
      console.log(
        `parts: ${parts.length} requests, ${sum(parts)} tokens of conversation, at most ${Math.max(...parts)}; one plan: ${whole.length}, ${sum(whole)}, ${Math.max(...whole)}`,
      );
    expect(Math.max(...parts)).toBeLessThan(Math.max(...whole) / 2);
    expect(sum(parts)).toBeLessThan(sum(whole));
  });

  it("goes on in a new conversation after a restart, with the finished parts left alone", async () => {
    const one = start("one");
    const script = model(true);
    let calls = 0;
    await one.say(REQUEST, (m) => {
      const step = script(m);
      // the window is closed in the middle of the third package
      return ++calls > 12 || /P3 NOW/.test(String(m.at(-1)!.content))
        ? "I stop here for today, blocked by the end of the day?"
        : step;
    });
    const before = one.ledger();
    const done = before.parts!.filter((p) => p.state === "done").length;
    expect(done).toBe(2);
    restart("one");
    const two = start("two");
    await two.say("continue", script);
    const t = two.ledger();
    expect(t.id).toBe(before.id);
    expect(t.status).toBe("completed");
    expect(count("edit")).toBe(5);
    expect(count("read_file")).toBe(5);
    // the conversation is new: what was done is known from the handoffs
    expect(two.requests[0]).toMatch(/P2 done: Migrate billing\. changed/);
  });

  it.each([
    [
      "the plan with the same content",
      "update_plan",
      { set: [{ step: 1, status: "done" }] },
    ],
    ["a run that is not allowed", "run_tests", { files: ["a.spec.ts"] }],
  ])("%s again and again ends the turn", async (_, name, args) => {
    const one = start("one");
    let n = 0;
    await one.say("Change the price in a.ts", () => {
      if (++n > 40) throw new Error("it goes on and on");
      return n === 1
        ? [
            [
              "update_plan",
              {
                objective: "x",
                steps: [{ text: "Change a.ts" }, { text: "Change b.ts" }],
              },
            ],
          ]
        : [[name, args]];
    });
    expect(n).toBeLessThan(20);
    expect(one.ledger().status).toBe("blocked");
  });

  it("stopping between two parts is not the end", async () => {
    const one = start("one");
    const script = model(true);
    let stopped = 0;
    await one.say(REQUEST, (m) => {
      if (stopped === 0 && /P2 NOW/.test(String(m.at(-1)!.content))) {
        stopped++;
        return "The first package is migrated.";
      }
      return script(m);
    });
    expect(one.requests.join("\n")).toContain(
      "The task is not finished: part P2: Migrate billing is left.",
    );
    expect(one.ledger().status).toBe("completed");
  });
});
