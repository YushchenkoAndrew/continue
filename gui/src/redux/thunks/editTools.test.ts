import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const tmp = vi.hoisted(() => {
  const nodeFs = require("node:fs");
  const dir = nodeFs.realpathSync(
    nodeFs.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "edits-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  nodeFs.mkdirSync(dir + "/home");
  return dir as string;
});

import { cancelToolCall } from "../slices/sessionSlice";
import { Call, createReplay } from "../../util/test/replayHarness";

/**
 * Edits as models write them, through the whole turn: the answer over HTTP, the arguments, the
 * check before approval, the edit and what the next request says about it. The model is a script.
 */

const { repo, world, start, reset } = createReplay(tmp);
const SEED = "src/requests/detail.seed.ts";
const CONTENT = `import { Entity } from "./entity";

export async function seed(db: Db) {
  const request = await db.save(new Entity({ name: "a" }));
  await db.save(new Entity({ name: "b" }));
  return request;
}
`;
const TASK = `Change ${SEED} so that the first entity is called "first".`;
const onDisk = () => fs.readFileSync(path.join(repo, SEED), "utf8");
const read: Call = ["read_file", { filepath: SEED }];
const patch = (text: string): Call => ["apply_patch", { patch: text }];

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "replay");
  reset();
  world.contextLength = 65_536;
  fs.mkdirSync(path.dirname(path.join(repo, SEED)), { recursive: true });
  fs.writeFileSync(path.join(repo, SEED), CONTENT);
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const calls = (one: ReturnType<typeof start>) =>
  one.session().history.flatMap((h) => h.toolCallStates ?? []);
const outputOf = (c: { output?: { content: string }[] }) =>
  (c.output ?? []).map((o) => o.content).join("\n");
const WANT = CONTENT.replace('"a"', '"first"');

const HUNK = `@@
-  const request = await db.save(new Entity({ name: "a" }));
+  const request = await db.save(new Entity({ name: "first" }));`;

describe("one call is enough", () => {
  it.each<[string, Call]>([
    [
      "a patch without its first line, as reported",
      patch(`*** Update File: ${SEED}\n${HUNK}\n*** End Patch`),
    ],
    [
      "a patch in a fence, without its last line",
      patch(
        `\`\`\`\n*** Begin Patch\n*** Update File: ${SEED}\n${HUNK}\n\`\`\``,
      ),
    ],
    ["a unified diff", patch(`--- a/${SEED}\n+++ b/${SEED}\n${HUNK}\n`)],
    [
      "edits as text, with other names",
      [
        "multi_edit",
        {
          path: SEED,
          edits: JSON.stringify([{ oldText: '"a"', newText: '"first"' }]),
        },
      ],
    ],
    [
      "one edit without the list, with line numbers and an absolute path",
      [
        "multi_edit",
        {
          filepath: path.join(repo, SEED),
          old_string:
            '4|   const request = await db.save(new Entity({ name: "a" }));',
          new_string:
            '4|   const request = await db.save(new Entity({ name: "first" }));',
        },
      ],
    ],
    [
      "lines by number, with other names",
      [
        "replace_lines",
        {
          file_path: SEED,
          start_line: 4,
          end_line: 4,
          new_text:
            '  const request = await db.save(new Entity({ name: "first" }));',
        },
      ],
    ],
  ])("%s", async (_, call) => {
    const one = start(`one-${_}`);
    await one.say(TASK, [[read], [call], "Changed."]);
    expect(onDisk()).toBe(WANT);
    expect(calls(one).map((c) => c.status)).toEqual(["done", "done"]);
  });
});

describe("a failed edit leads on, not round in a circle", () => {
  const bad = (n: number) =>
    patch(
      `*** Update File: ${SEED}\n@@\n-  const request = db.create({ no: ${n} });\n+  const request = 1;\n`,
    );

  it("shows the lines of the file, and the corrected patch works", async () => {
    const one = start("corrected");
    await one.say(TASK, [
      [read],
      [bad(1)],
      [patch(`*** Update File: ${SEED}\n${HUNK}\n`)],
      "Changed.",
    ]);
    const failed = calls(one)[1];
    expect(failed.status).toBe("errored");
    expect(outputOf(failed)).toContain("apply_patch failed with the message:");
    expect(outputOf(failed)).not.toContain("try something else");
    expect(outputOf(failed)).toContain("Send the patch again");
    expect(onDisk()).toBe(WANT);
  });

  it("the same broken patch is told apart from a new one", async () => {
    const one = start("same-again");
    await one.say(TASK, [[read], [bad(1)], [bad(1)], "I could not do it."]);
    expect(outputOf(calls(one)[1])).not.toContain("already failed");
    expect(outputOf(calls(one)[2])).toContain(
      "This exact apply_patch call already failed",
    );
  });

  it("after two failures another way is named, after four it ends", async () => {
    const one = start("other-way");
    await one.say(TASK, [
      [read],
      [bad(1)],
      [bad(2)],
      [bad(3)],
      [bad(4)],
      "I could not do it.",
    ]);
    const [, first, second, , fourth] = calls(one).map(outputOf);
    expect(first).not.toContain("failed edit");
    expect(second).toMatch(/failed edit 2 of .*replace_lines/);
    expect(fourth).toMatch(/failed edit 4 of .*Stop trying/);
    expect(onDisk()).toBe(CONTENT);
  });

  it("failures count from the last change that was made", async () => {
    const one = start("count-anew");
    await one.say(TASK, [
      [read],
      [bad(1)],
      [patch(`*** Update File: ${SEED}\n${HUNK}\n`)],
      [bad(2)],
      "Changed.",
    ]);
    expect(outputOf(calls(one)[3])).not.toContain("failed edit");
  });

  it("an edit that is there already is no failure to work around", async () => {
    const one = start("there-already");
    const add = patch(
      `*** Update File: ${SEED}\n@@\n   await db.save(new Entity({ name: "b" }));\n+  await db.save(new Entity({ name: "c" }));\n`,
    );
    await one.say(TASK, [[read], [add], [add], "Changed."]);
    expect(onDisk().match(/"c"/g)).toHaveLength(1);
    expect(outputOf(calls(one)[2])).toContain("go on with the next step");
    expect(outputOf(calls(one)[2])).not.toContain("failed edit");
  });
});

describe("several files, shown as one change", () => {
  const two = patch(
    `*** Update File: ${SEED}\n${HUNK}\n*** Add File: src/requests/other.ts\n+export const other = 1;\n`,
  );

  it("a no ends the turn, and the next message starts a new one", async () => {
    const one = start("rejected-change");
    const messenger = one.store.mockIdeMessenger;
    const info = await messenger.ide.getIdeInfo();
    vi.spyOn(messenger.ide, "getIdeInfo").mockResolvedValue({
      ...info,
      ideType: "vscode",
    });
    // the card says no while the editor waits, as `Reject` does
    messenger.responseHandlers.applyTransaction = async ({ toolCallId }) => {
      expect(one.session().isStreaming).toBe(true);
      one.store.dispatch(cancelToolCall({ toolCallId: toolCallId! }));
      return { status: "declined" };
    };
    await one.say(TASK, [[read], [two]]);
    expect(calls(one).map((c) => c.status)).toEqual(["done", "canceled"]);
    expect(one.session().isStreaming).toBe(false);
    expect(onDisk()).toBe(CONTENT);

    await one.say("Then leave it.", ["Nothing was changed."]);
    expect(one.session().history.at(-1)?.message.content).toBe(
      "Nothing was changed.",
    );
  }, 5000);
});
