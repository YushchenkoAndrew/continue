import type { RuleWithSource } from "core";
import { clearRepoCache } from "core/git/gitCore";
import { currentVerifications } from "core/util/taskLedger";
import { loadTask, saveTask } from "core/util/taskStore";
import { workspaceChanged } from "core/util/workspaceVersion";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "evidence-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import { runtimeStopped } from "../../util/agentRuntime";
import {
  flushTasks,
  requestShapes,
  taskReport,
} from "../../util/taskExecution";
import { createReplay, Step } from "../../util/test/replayHarness";
import type { WireBody } from "../../util/test/wireModel";
import { investigator } from "../../util/test/investigator";
import {
  NEW_TEST,
  PROJECT,
  REQUEST_TEXT,
  writeRequestsProject,
} from "../../util/test/requestsProject";

/**
 * The reported task from beginning to end, on a project with the same shape. Tools, Git, storage,
 * trimming, provider and HTTP are real; the model is a stand-in that decides from what it is sent.
 */

const { repo, git, world, start, restart, reset } = createReplay(tmp);
beforeEach(() => {
  vi.stubEnv("NODE_ENV", "replay"); // lifts the limit of 25 steps that tests have
  reset();
  writeRequestsProject(repo, git);
  // a project with rules, as real ones have
  world.rules = [
    {
      name: "House rules",
      source: "rules-block",
      rule: Array.from(
        { length: 60 },
        (_, i) => `- Rule ${i}: keep the style of the surrounding code (${i}).`,
      ).join("\n"),
    } as RuleWithSource,
  ];
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const ran = (name: string) =>
  world.executed.filter(([n]) => n === name).map(([, a]) => a);

/** What every request has to be, whatever happened before it. */
function soundRequests(bodies: WireBody[]) {
  for (const [n, { messages }] of bodies.entries()) {
    const open: string[] = [];
    for (const m of messages) {
      if (m.role === "tool")
        expect(open.shift(), `request ${n}`).toBe(m.tool_call_id);
      else {
        expect(open, `request ${n}: a call without its result`).toEqual([]);
        for (const c of m.tool_calls ?? []) open.push(c.id);
      }
    }
    expect(open, `request ${n}`).toEqual([]);
  }
}
const textOf = (b: WireBody) => b.messages.map((m) => m.content).join("\n");
const read = (p: keyof typeof PROJECT, more = {}): Step => [
  ["read_file", { filepath: PROJECT[p].path, ...more }],
];
const search = (query: string): Step => [["grep_search", { query }]];
const show = (rev = "HEAD"): Step => [["git_show", { rev }]];
const change = (p: keyof typeof PROJECT, text = "// changed\n") => {
  const file = path.join(repo, PROJECT[p].path);
  fs.appendFileSync(file, text);
  workspaceChanged([pathToFileURL(file).toString()], false); // what the editor's watcher reports
};

it("the reported task: evidence is collected once, survives, and leads to a verified test", async () => {
  const model = investigator();
  const one = start("one");
  await one.say(REQUEST_TEXT, model.next);
  const { bodies } = one;

  // every file once, every commit once, no search for what is known in other words
  expect(ran("read_file").map((a) => a.filepath)).toEqual(
    ["spec", "seed", "dto", "contextSeed", "fixture", "factory"].map(
      (p) => PROJECT[p as keyof typeof PROJECT].path,
    ),
  );
  expect(ran("git_show")).toHaveLength(1);
  expect(ran("git_log")).toHaveLength(1);
  expect(ran("grep_search").map((a) => a.query)).toEqual(["output", "answer"]);
  // nothing that was found was missing from a later request
  expect(model.lost).toEqual([]);
  expect(world.compactions).toEqual([]);
  // the investigation ends in the change and its verification
  expect(ran("create_new_file")).toHaveLength(1);
  expect(ran("run_tests")).toHaveLength(1);
  expect(fs.existsSync(path.join(repo, NEW_TEST))).toBe(true);
  expect(one.ledger().status).toBe("completed");

  // what the server got: the request, every call with its result, and the state of the task
  soundRequests(bodies);
  for (const [n, b] of bodies.entries()) {
    expect(textOf(b)).toContain("Check that the id and name at the root level");
    if (n > 1) expect(b.messages.at(-1)!.content).toContain("TASK STATE");
    // the result of the step before is there in full
    if (n > 0) expect(b.messages.at(-1)!.role).toBe("tool");
  }
  // results that made room are named in the state, never passed over
  const state = bodies.at(-1)!.messages.at(-1)!.content;
  for (const ref of requestShapes("one").at(-1)!.missing)
    expect(state).toMatch(new RegExp(`any more: .*\\b${ref}\\b`));
  // the diagnosis says the same as the bodies, without any of their text
  const shapes = requestShapes("one");
  expect(shapes).toHaveLength(bodies.length);
  expect(shapes.every((r) => r.hasUserRequest && !r.unpaired.length)).toBe(
    true,
  );
  const kept = JSON.stringify([
    shapes,
    taskReport("one"),
    loadTask(one.ledger().workspace, one.ledger().id),
  ]);
  for (const p of Object.values(PROJECT)) expect(kept).not.toContain(p.needs);
}, 60_000);

describe("continuity", () => {
  it("the model's reasoning goes along with the calls of the same turn", async () => {
    world.thinking = (n) => `CONCLUSION-${n}`;
    const one = start("one");
    await one.say(REQUEST_TEXT, [read("dto"), read("fixture"), "stop", "stop"]);
    const reasoning = (b: WireBody) =>
      b.messages.flatMap((m) => m.reasoning_content ?? []);
    expect(reasoning(one.bodies[2])).toEqual(["CONCLUSION-0", "CONCLUSION-1"]);
    const before = one.bodies.length;
    await one.say("and what about the factory?", [read("factory"), "stop"]);
    // of an earlier turn the answer counts, not how it was found
    expect(reasoning(one.bodies[before])).toEqual([]);
  });

  it("a compaction keeps the request, the state and what was found, and nothing runs again", async () => {
    // so small that shortening old results cannot be enough
    world.contextLength = 14_000;
    world.brief = "GOAL: something. FINDINGS: some files were read.";
    const one = start("one");
    const last = "Take the approved vendor as the example.";
    const seed = read("seed", { startLine: 70, endLine: 110 });
    await one.say(REQUEST_TEXT, [show(), seed, "stop", "stop"]);
    const before = one.bodies.length;
    await one.say(last, [
      read("contextSeed"),
      read("fixture"),
      read("dto"),
      read("factory"),
      read("spec"),
      seed,
      "stop",
      "stop",
    ]);
    // the record takes the place of the older conversation; no model was asked for a summary
    expect(one.ledger().metrics.compactions).toBeGreaterThan(0);
    expect(world.compactions).toEqual([]);
    soundRequests(one.bodies);
    const compacted = one.bodies
      .slice(before)
      .filter((b) => textOf(b).includes("was replaced by this record"));
    expect(compacted.length).toBeGreaterThan(0);
    for (const b of compacted) {
      const text = textOf(b);
      expect(text).toContain("Check that GET /v1/requests/:id returns");
      expect(text).toContain(last);
      expect(text).toContain("TASK STATE");
      expect(text).toContain("EVIDENCE COLLECTED SO FAR");
    }
    // the seed had left the conversation: the kept result was handed back in full
    expect(
      ran("read_file").filter((a) => a.filepath === PROJECT.seed.path),
    ).toHaveLength(1);
    expect(one.outputs().at(-1)).toContain(
      "collected earlier, so nothing was run",
    );
    expect(one.outputs().at(-1)).toContain(PROJECT.seed.needs);
  }, 30_000);

  it("a summariser that fails costs no evidence and not the request", async () => {
    world.contextLength = 14_000;
    world.brief = "";
    const one = start("one");
    await one.say(REQUEST_TEXT, [
      read("spec"),
      read("seed"),
      read("contextSeed"),
      read("factory"),
      read("dto"),
      "stop",
      "stop",
    ]);
    soundRequests(one.bodies);
    for (const b of one.bodies)
      expect(textOf(b)).toContain("Check that GET /v1/requests/:id returns");
  }, 30_000);

  it("a result that was shortened can be had back by its id, without running it", async () => {
    world.budget = { off: ["compaction"] };
    // not at the edge, where a few tokens decide whether there is a summary as well
    world.contextLength = 35_000;
    const model = investigator();
    const one = start("one");
    await one.say(REQUEST_TEXT, (messages) => {
      const step = model.next(messages);
      return Array.isArray(step) && step[0][0] === "create_new_file"
        ? "stop"
        : step;
    });
    const n = world.executed.length;
    const { ref } = one
      .ledger()
      .ops.find((o) => o.target === PROJECT.dto.path)!;
    expect(requestShapes("one").at(-1)!.short).toContain(ref);
    expect(one.requests.at(-1)).toMatch(
      new RegExp(`Not in full in this conversation any more:.*${ref}`),
    );
    await one.say("continue", [
      [["get_task_state", { evidence: ref }]],
      [["get_task_state", { evidence: "E99" }]],
      "stop",
      "stop",
    ]);
    const [full, unknown] = one.outputs().slice(-2);
    expect(full).toContain("title15: string;");
    expect(unknown).toContain("There is no result E99");
    expect(world.executed).toHaveLength(n);
  }, 60_000);

  it("after a restart results that changed are not shown as current", async () => {
    const one = start("one");
    await one.say(REQUEST_TEXT, [
      read("dto"),
      read("fixture"),
      show(),
      search("output"),
      "stop",
      "stop",
    ]);
    runtimeStopped("one", one.session().history, false);
    await flushTasks();
    restart("one");
    change("dto");
    const two = start("two");
    await two.say("continue", ["stop", "stop"]);
    const state = two.requests[0];
    const known = state.slice(state.indexOf("Already found out"));
    expect(state).toContain("Check that GET /v1/requests/:id returns");
    expect(known).toContain(`read ${PROJECT.fixture.path}`);
    expect(known).toContain("git_show: 1 file(s) changed");
    // the search had found something in the file that changed
    expect(known).toMatch(
      /Out of date: E\d+ output \(\S*request-details\.response\.dto\.ts changed\)/,
    );
    // the changed file was read again for the resumed task, so it is current
    expect(textOf(two.bodies[0])).toContain("(changed since it was last read)");
  });
});

describe("D: what was found out is there after a restart", () => {
  async function before() {
    const one = start("one");
    await one.say(REQUEST_TEXT, [
      search("output"),
      [["file_outline", { filepath: PROJECT.dto.path }]],
      [["file_outline", { filepath: PROJECT.fixture.path }]],
      show(),
      "stop",
      "stop",
    ]);
    runtimeStopped("one", one.session().history, false);
    await flushTasks();
    const ops = one.ledger().ops;
    const ref = (tool: string, target = "") =>
      ops.find((o) => o.tool === tool && o.target.includes(target))!.ref!;
    restart("one");
    world.executed = [];
    return {
      grep: ref("grep_search"),
      dto: ref("file_outline", PROJECT.dto.path),
      fixture: ref("file_outline", PROJECT.fixture.path),
      commit: ref("git_show"),
    };
  }
  const state = (evidence: string, refresh?: string): Step => [
    ["get_task_state", { evidence, ...(refresh && { refresh }) }],
  ];

  it("by its id, without running anything, and it says how old it is", async () => {
    const e = await before();
    const two = start("two");
    await two.say("continue", [
      state(e.grep),
      state(e.dto),
      state(e.commit),
      "stop",
      "stop",
    ]);
    const [grep, dto, commit] = two.outputs().slice(-3);
    expect(grep).toMatch(
      /was collected \d+ minutes ago, before a restart; the files in it have not changed since; whether other files belong in it now was not checked/,
    );
    expect(grep).toContain("./src/");
    expect(dto).toContain("what it depends on has not changed since");
    expect(dto).toMatch(/class|interface/);
    expect(commit).toContain("commit ");
    expect(world.executed.map(([n]) => n)).not.toEqual(
      expect.arrayContaining(["grep_search"]),
    );
    expect(count("file_outline") + count("git_show")).toBe(0);
    // the model is told which there are
    expect(two.requests[0]).toMatch(
      new RegExp(`Not in full in this conversation any more:.*${e.dto}`),
    );
  });

  it("only what the changed file is in is out of date; the rest stays", async () => {
    const e = await before();
    change("dto");
    const two = start("two");
    await two.say("continue", [state(e.dto), state(e.fixture), "stop", "stop"]);
    const [dto, fixture] = two.outputs().slice(-2);
    expect(dto).toContain("is out of date");
    expect(dto).toContain("changed");
    expect(fixture).toContain("has not changed since");
    expect(count("file_outline")).toBe(0);
  });

  it("is made again when a reason is given, and only then", async () => {
    const e = await before();
    const two = start("two");
    await two.say("continue", [
      state(e.grep, "new files were added"),
      "stop",
      "stop",
    ]);
    expect(count("grep_search")).toBe(1);
    expect(two.outputs().at(-1)).toContain("collected again");
  });

  it("a test that passed before the file was changed by somebody is no proof any more", async () => {
    world.structuredTests = true;
    world.testResult = "Tests: 1 passed, 1 total";
    const file = "src/requests/details.e2e-spec.ts";
    const one = start("one");
    await one.say(REQUEST_TEXT, [
      [["create_new_file", { filepath: file, contents: "// t\n" }]],
      [["run_tests", { files: [file] }]],
      "I stop here?",
    ]);
    expect(currentVerifications(one.ledger())).toHaveLength(1);
    const kept = one.ledger();
    const { id } = kept;
    const again = async () => {
      restart("one");
      restart("two");
      const { workspace } = kept;
      const l = loadTask(workspace, id)!;
      saveTask({ ...l, rev: l.rev + 1, status: "interrupted" });
      const two = start("two");
      await two.say("continue", ["I stop here?", "stop"]);
      expect(two.ledger().id).toBe(id);
      return currentVerifications(two.ledger());
    };
    expect(await again()).toHaveLength(1);
    fs.writeFileSync(path.join(repo, file), "// changed by the user\n");
    expect(await again()).toHaveLength(0);
  });

  it("switched off nothing is on the disk", async () => {
    world.budget = { off: ["keep"] };
    const e = await before();
    const kept = fs
      .readdirSync(path.join(tmp, "home", "tasks"), { recursive: true })
      .filter((f) => String(f).endsWith(".evidence"));
    expect(kept).toEqual([]);
    const two = start("two");
    await two.say("continue", [state(e.dto), "stop", "stop"]);
    expect(two.outputs().at(-1)).toContain("is not kept any more");
  });
  const count = (name: string) => ran(name).length;
});

describe("evidence", () => {
  const count = (name: string) => ran(name).length;

  it("holds through a plan, a test run and a change elsewhere, and goes with a change of its own", async () => {
    const one = start("one");
    const query = "approved_vendor";
    await one.say(REQUEST_TEXT, [
      search(query),
      [["update_plan", { goal: "Test", steps: [{ text: "Read the seed" }] }]],
      [["run_tests", { files: [PROJECT.spec.path] }]],
      search(query),
      "stop",
      "stop",
    ]);
    expect(count("grep_search")).toBe(1);
    change("factory");
    await one.say("go on", [search(query), "stop", "stop"]);
    expect(count("grep_search")).toBe(1);
    expect(one.outputs().at(-1)).toContain(
      "Changed since, without touching it: context-fields/context-field.factory.ts",
    );
    change("factory", "// approved_vendor\n");
    await one.say("go on", [search(query), "stop", "stop"]);
    expect(count("grep_search")).toBe(2);
    expect(one.ledger().events.filter((e) => e.kind === "retry")).toMatchObject(
      [{ text: expect.stringContaining("context-field.factory.ts changed") }],
    );
  });

  it("a changed file is out of date in the next request, and only that file", async () => {
    const one = start("one");
    await one.say(REQUEST_TEXT, [read("dto"), read("fixture"), "stop", "stop"]);
    change("dto");
    const n = one.requests.length;
    await one.say("go on", [read("fixture"), read("dto"), "stop", "stop"]);
    const first = one.requests[n];
    expect(first).toMatch(/Out of date: E1 .*the file changed/);
    expect(first).toContain(`E2 read ${PROJECT.fixture.path}`);
    expect(first).not.toContain(`E1 read ${PROJECT.dto.path}`);
    expect(ran("read_file").map((a) => a.filepath)).toEqual([
      PROJECT.dto.path,
      PROJECT.fixture.path,
      PROJECT.dto.path,
    ]);
    expect(one.ledger().metrics.invalidated).toBe(1);
  });

  it("another commit makes results about HEAD old; a commit by its hash stays", async () => {
    const one = start("one");
    await one.say(REQUEST_TEXT, [show(), "stop", "stop"]);
    const hash = /^commit (\w+)/m.exec(one.outputs()[0])![1];
    await one.say("go on", [show(hash.slice(0, 10)), "stop", "stop"]);
    expect(count("git_show")).toBe(1); // the same commit under its own name
    git("commit", "-q", "--allow-empty", "-m", "later");
    await one.say("go on", [show(), "stop", "stop"]);
    expect(count("git_show")).toBe(2);
    expect(one.outputs().at(-1)).toMatch(
      /HEAD of shop is now \w+; it was \w+ when E1/,
    );
    expect(one.ledger().events.some((e) => e.kind === "git")).toBe(true);
  });

  it("the model can have a call made again, with a reason that is kept", async () => {
    const one = start("one");
    const again = (refresh: string): Step => [
      ["get_task_state", { evidence: "E1", refresh }],
    ];
    await one.say(REQUEST_TEXT, [
      search("output"),
      again("the list looked too short"),
      "stop",
      "stop",
    ]);
    expect(count("grep_search")).toBe(2);
    expect(one.outputs()[1]).toContain(
      "collected again (the list looked too short)",
    );
    expect(one.outputs()[1]).toContain("It is the same as before");
    expect(one.ledger().events).toMatchObject([
      { kind: "retry", text: expect.stringContaining("looked too short") },
    ]);
  });

  it("Git questions stay with one repository, and results of two are told apart", async () => {
    const inner = path.join(repo, "libs", "inner");
    fs.mkdirSync(inner, { recursive: true });
    fs.writeFileSync(path.join(inner, "b.ts"), "// inner\n");
    git("-C", inner, "init", "-q", "-b", "main");
    git("-C", inner, "add", "-A");
    git("-C", inner, "commit", "-q", "-m", "inner commit");
    clearRepoCache();
    const one = start("one");
    await one.say(REQUEST_TEXT, [show(), "stop", "stop"]);
    // the user looks at a file of the other repository meanwhile
    world.openFile = path.join(inner, "b.ts");
    await one.say("go on", [
      [["git_log", { limit: 3 }]],
      [["git_file_history", { path: "libs/inner/b.ts" }]],
      "stop",
      "stop",
    ]);
    await one.say("go on", [show(), "stop", "stop"]);
    expect(count("git_show")).toBe(1);
    const [shown, log, history] = one.outputs();
    expect(shown).toContain("subject: HOT - FIX");
    expect(log).toContain("HOT - FIX");
    expect(log).not.toContain("inner commit");
    expect(history).toContain("inner commit");
    expect(history).toMatch(
      /This is the repository \S*inner .*must not be mixed/,
    );
    expect(new Set(one.ledger().ops.map((o) => o.repo)).size).toBe(2);
  });
});

describe("the same search after a change", () => {
  it("says what is different; the whole result can be had by its id", async () => {
    for (let i = 0; i < 12; i++)
      fs.writeFileSync(
        path.join(repo, `src/part-${i}.ts`),
        `// ${"filler ".repeat(12)}\nexport const shipping${i} = rate(${i}); // ${"cost ".repeat(20)}\n`,
      );
    const one = start("one");
    await one.say(REQUEST_TEXT, [
      search("shipping"),
      [
        [
          "create_new_file",
          {
            filepath: "src/shipping-new.ts",
            contents: "export const shippingNew = 1;\n",
          },
        ],
      ],
      search("shipping"),
      "stop",
      "stop",
    ]);
    const [first, , second] = one.outputs();
    expect(second).toMatch(
      /Compared with E\d+, the same search before files changed:/,
    );
    expect(second).toContain("src/shipping-new.ts");
    expect(second).toContain("shippingNew = 1");
    expect(second).not.toContain("rate(3)");
    expect(second.length).toBeLessThan(first.length / 2);
    const ref = /get_task_state evidence="(E\d+)"/.exec(second)![1];
    await one.say("continue", [
      [["get_task_state", { evidence: ref }]],
      "stop",
      "stop",
    ]);
    const whole = one.outputs().at(-1)!;
    expect(whole).toContain("rate(3)");
    expect(whole).toContain("shippingNew = 1");
  });
});

describe("loops and progress", () => {
  it("a model that ignores every answer is brought to an end, and the task is kept", async () => {
    const one = start("one");
    const asked = await one.say(REQUEST_TEXT, (messages) =>
      messages.length > 60 ? "stop" : show(),
    );
    expect(ran("git_show")).toHaveLength(1);
    expect(asked).toBeLessThan(14);
    // the last request has no tools and asks for what is known
    const last = one.bodies.at(-1)!;
    expect(last.tools ?? []).toEqual([]);
    expect(last.messages.at(-1)!.content).toContain("no tools are available");
    expect(one.ledger()).toMatchObject({
      status: "blocked",
      blocker: expect.stringContaining("brought nothing new"),
    });
    // the user says something: it goes on where it was
    const { id } = one.ledger();
    await one.say("the format is the one from the ticket, go on", [
      read("dto"),
      "stop",
      "stop",
    ]);
    expect(one.ledger().id).toBe(id);
    expect(one.ledger().blocker).toBeUndefined();
    expect(ran("read_file")).toHaveLength(1);
  });

  it("the same words in other patterns are searched twice at most when a result was cut", async () => {
    const one = start("one");
    await one.say(REQUEST_TEXT, [
      search("output.*answer"),
      search("answer.*output"),
      search("(answer|output).*(output|answer)"),
      "stop",
      "stop",
    ]);
    expect(ran("grep_search")).toHaveLength(2);
    expect(one.outputs()[2]).toContain("nothing was run");
  });

  it("looking on and on after there is enough needs a question", async () => {
    const one = start("one");
    const more = Array.from({ length: 13 }, (_, i) => search(`output_${i}_3`));
    await one.say(REQUEST_TEXT, [
      read("spec"),
      read("dto"),
      ...more,
      [["save_task_state", { unknowns: ["Which vendor does the seed use?"] }]],
      read("seed"),
      "stop",
      "stop",
    ]);
    const refused = one
      .outputs()
      .filter((o) => o.includes("lookups were made"));
    expect(refused.length).toBeGreaterThan(0);
    expect(refused[0]).toContain("Write the test now");
    expect(ran("read_file").at(-1)).toEqual({ filepath: PROJECT.seed.path });
  });

  it("a failed run puts a finished step in doubt, a passed one settles it", async () => {
    world.testResult = "Tests: 1 failed, 1 total";
    const one = start("one");
    const edit = (from: string, to: string): Step => [
      [
        "multi_edit",
        {
          filepath: PROJECT.factory.path,
          edits: [{ old_string: from, new_string: to }],
        },
      ],
    ];
    const done = (step: number): Step => [
      ["update_plan", { set: [{ step, status: "done" }] }],
    ];
    const run: Step = [["run_tests", { files: [PROJECT.spec.path] }]];
    await one.say(
      "Fix the factory: it must pass the whole raw object. Run the tests.",
      [
        [
          [
            "update_plan",
            { goal: "Fix", steps: [{ text: "Fix the factory" }] },
          ],
        ],
        read("factory"),
        edit("raw.answer", "raw"),
        done(1),
        run,
        "It is fixed.",
        "stop",
      ],
    );
    expect(one.ledger().steps).toMatchObject([
      { state: "needs_verification", note: expect.stringContaining("failed") },
    ]);
    expect(one.ledger().status).not.toBe("completed");
    expect(one.requests.at(-1)).toContain("is not settled");
    world.testResult = "Tests: 1 passed, 1 total";
    await one.say("go on and run the tests", [
      edit("SelectOutputField(raw)", "SelectOutputField({ ...raw })"),
      run,
      "Fixed.",
    ]);
    expect(one.ledger().steps[0].state).toBe("completed");
    expect(one.ledger().status).toBe("completed");
  });

  it("saying it again does not make a guess a fact", async () => {
    const one = start("one");
    const guess = (state: string, evidence?: string): Step => [
      [
        "save_task_state",
        {
          hypotheses: [{ text: "The factory drops the name", state, evidence }],
        },
      ],
    ];
    await one.say(REQUEST_TEXT, [
      read("factory"),
      guess("unconfirmed"),
      guess("confirmed"),
      "stop",
      "stop",
    ]);
    const finding = () =>
      one.ledger().findings.find((f) => f.kind === "hypothesis");
    expect(finding()).toMatchObject({ state: "unconfirmed" });
    await one.say("go on", [
      guess("confirmed", "it only passes raw.answer (E1)"),
      "stop",
      "stop",
    ]);
    expect(finding()).toMatchObject({ state: "confirmed", refs: ["E1"] });
  });
});

describe("isolation", () => {
  it("a new task starts without the evidence of the one before", async () => {
    const one = start("one");
    await one.say(REQUEST_TEXT, [read("dto"), show(), "stop", "stop"]);
    const first = one.ledger();
    const n = one.bodies.length;
    // both results are there: when Git fails on a busy machine this says so, and not the ids below
    expect(first.ops.map((o) => [o.ref, o.status])).toEqual([
      ["E1", "ok"],
      ["E2", "ok"],
    ]);
    await one.say(
      "Implement a completely different thing: a colour picker for the settings page with keyboard navigation and presets",
      [read("factory"), "stop", "stop"],
    );
    const second = one.ledger();
    expect(second.id).not.toBe(first.id);
    const state = one.requests.slice(n).join("\n");
    expect(state).not.toContain(`read ${PROJECT.dto.path}`);
    // and its ids do not mean two things
    expect(second.ops.map((o) => o.ref)).toEqual(["E3"]);
  });
});
