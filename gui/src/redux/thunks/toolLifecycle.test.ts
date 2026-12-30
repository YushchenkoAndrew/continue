import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "lifecycle-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import type { MessageModes, ToolStatus } from "core";
import { Call, createReplay } from "../../util/test/replayHarness";
import {
  acceptToolCall,
  cancelToolCall,
  errorToolCall,
  setMode,
  setToolCallCalling,
  updateToolCallOutput,
} from "../slices/sessionSlice";

/** A tool call from the answer of the model to its one result, whatever is wrong with it. */

const { repo, world, start, reset } = createReplay(tmp);
const FILE = "src/a.ts";
const at = (p: string) => path.join(repo, p);
const text = () => fs.readFileSync(at(FILE), "utf8");

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "replay");
  reset();
  world.contextLength = 65_536;
  world.policies = {};
  fs.mkdirSync(at("src"), { recursive: true });
  fs.writeFileSync(at(FILE), "const a = 1;\nconst b = 2;\n");
  fs.rmSync(at("made"), { force: true });
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

type One = ReturnType<typeof start>;
const calls = (one: One) =>
  one.session().history.flatMap((h) => h.toolCallStates ?? []);
const said = (c: { output?: { content: string }[] }) =>
  (c.output ?? []).map((o) => o.content).join("\n");
/** Every call has exactly one result in the conversation, under its own id. */
const resultsOf = (one: One) =>
  one
    .session()
    .history.flatMap((h) =>
      h.message.role === "tool" ? [h.message.toolCallId] : [],
    );
const read: Call = ["read_file", { filepath: FILE }];
const edit: Call = [
  "multi_edit",
  { filepath: FILE, edits: [{ old_string: "a = 1", new_string: "a = 9" }] },
];

describe("only what was offered is run", () => {
  const WRITES: Call[] = [
    edit,
    ["create_new_file", { filepath: "made", contents: "x" }],
    ["run_terminal_command", { command: "touch made" }],
    [
      "replace_lines",
      { filepath: FILE, startLine: 1, endLine: 1, newText: "" },
    ],
    [
      "apply_patch",
      {
        patch: `*** Begin Patch\n*** Update File: ${FILE}\n@@\n-const a = 1;\n+const a = 9;\n*** End Patch`,
      },
    ],
  ];

  it.each<[MessageModes, Call]>(
    (["plan", "chat"] as const).flatMap((m) =>
      WRITES.map((c): [MessageModes, Call] => [m, c]),
    ),
  )("%s mode: %j changes nothing", async (mode, call) => {
    const one = start(`${mode}-${call[0]}`);
    one.store.dispatch(setMode(mode));
    await one.say("Look at the file", [[call], "I can not."]);
    const [c] = calls(one);
    expect(c.status).toBe("errored");
    expect(said(c)).toMatch(/not available in (Plan|Chat) mode/);
    expect(resultsOf(one)).toEqual([c.toolCallId]);
    expect(text()).toBe("const a = 1;\nconst b = 2;\n");
    expect(fs.existsSync(at("made"))).toBe(false);
  });

  it("a tool the user has turned off stays off, edits too", async () => {
    world.policies = {
      multi_edit: "disabled",
      run_terminal_command: "disabled",
    };
    const one = start("off");
    await one.say("Change it", [
      [read],
      [edit, ["run_terminal_command", { command: "touch made" }]],
      "I can not.",
    ]);
    const [, a, b] = calls(one);
    for (const c of [a, b]) {
      expect(c.status).toBe("errored");
      expect(said(c)).toContain("turned off by the user");
    }
    expect(text()).toContain("a = 1");
    expect(fs.existsSync(at("made"))).toBe(false);
  });

  it("a name that does not exist is answered with the ones that are near", async () => {
    const one = start("unknown");
    await one.say("Look", [
      [
        ["readFile", { filepath: FILE }],
        ["deploy_everything", {}],
      ],
      [read],
      "It has two lines.",
    ]);
    const [near, none, right] = calls(one);
    expect(said(near)).toContain("Did you mean read_file?");
    expect(said(none)).toMatch(
      /no tool named "deploy_everything".*Your tools: read_file/,
    );
    expect(right.status).toBe("done");
    expect(resultsOf(one).sort()).toEqual(
      calls(one)
        .map((c) => c.toolCallId)
        .sort(),
    );
  });
});

describe("arguments", () => {
  it("one call that is not valid says why, and does not take the others with it", async () => {
    const one = start("mixed");
    await one.say("Look", [
      [
        read,
        ["read_file", {}],
        ["read_file", { filepath: FILE, startLine: "two" }],
      ],
      "Done.",
    ]);
    const [good, missing, wrong] = calls(one);
    expect(good.status).toBe("done");
    expect(said(good)).toContain("const a = 1;");
    expect(missing.status).toBe("errored");
    expect(said(missing)).toMatch(/`filepath` is missing.*read_file takes/s);
    expect(said(wrong)).toContain(
      '`startLine` must be a whole number, not "two"',
    );
    expect(resultsOf(one)).toHaveLength(3);
    // the server gets each result under the id of its call
    const sent = one.bodies
      .at(-1)!
      .messages.filter((m: any) => m.role === "tool");
    expect(sent.map((m: any) => m.tool_call_id)).toEqual(
      calls(one).map((c) => c.toolCallId),
    );
  });

  it("a command with an argument the tool does not have is not run without it", async () => {
    const one = start("cwd");
    await one.say("Run it", [
      [["run_terminal_command", { command: "touch made", cwd: "src" }]],
      "Ok.",
    ]);
    expect(said(calls(one)[0])).toMatch(/no argument `cwd`.*cd <folder>/);
    expect(fs.existsSync(at("made"))).toBe(false);
  });
});

describe("how a call ended stands", () => {
  const ends: [ToolStatus, (id: string) => any][] = [
    ["done", (toolCallId) => acceptToolCall({ toolCallId })],
    ["errored", (toolCallId) => errorToolCall({ toolCallId })],
    ["canceled", (toolCallId) => cancelToolCall({ toolCallId })],
  ];
  it.each(ends)("%s is not changed by what comes later", (status, end) => {
    const id = "c1";
    const { store, session } = start(`end-${status}`, [
      { message: { role: "user", content: "x" }, contextItems: [] },
      {
        message: { role: "assistant", content: "" },
        contextItems: [],
        toolCallStates: [
          {
            toolCallId: id,
            status: "calling",
            parsedArgs: {},
            toolCall: {
              id,
              type: "function",
              function: { name: "read_file", arguments: "{}" },
            },
          },
        ],
      },
    ] as any);
    store.dispatch(end(id));
    for (const [, other] of ends) store.dispatch(other(id));
    store.dispatch(setToolCallCalling({ toolCallId: id }));
    const now = () => session().history[1].toolCallStates![0];
    expect(now().status).toBe(status);
    if (status !== "canceled") return;
    store.dispatch(
      updateToolCallOutput({
        toolCallId: id,
        contextItems: [{ name: "late", description: "", content: "late" }],
      }),
    );
    expect(now().output).toBeUndefined();
  });
});
