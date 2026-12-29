import type { ChatMessage } from "core";
import { NEW_TEST, Part, PROJECT } from "./requestsProject";
import type { Call, Step } from "./replayHarness";

/**
 * A stand-in for the model in the reported task. It has no memory but the request it is given: at
 * every step it looks whether the facts it needs are in there, and collects again what is missing.
 * So it repeats itself exactly where the extension loses something. It also has the habits of the
 * report: the same Git questions and the same words in another order, again and again.
 */

const everything = (messages: ChatMessage[]) =>
  messages
    .filter((m) => m.role === "tool" || m.role === "user")
    .map((m) =>
      typeof m.content === "string" ? m.content : JSON.stringify(m.content),
    )
    .join("\n");

const read = (p: Part): Call => ["read_file", { filepath: PROJECT[p].path }];
const search = (query: string): Call => ["grep_search", { query }];
const HEAD: Call = ["git_show", { rev: "HEAD" }];

/** What it does whatever the request says: the opening, and the habits in between. */
const HABITS: (Call | Part)[] = [
  ["git_log", { limit: 5 }],
  HEAD,
  search("output"),
  search("answer"),
  "spec",
  search("output answer"),
  search("answer output"),
  "seed",
  "dto",
  ["git_log", {}],
  HEAD,
  "contextSeed",
  search("output"),
  "fixture",
  HEAD,
  "spec",
  "factory",
  "seed",
];

const MAX_STEPS = 60;

export function investigator(verdict = "It fails, which shows the bug.") {
  let habit = 0;
  let written = false;
  let ran = false;
  /** Steps at which a fact it had once was not in the request any more. */
  const lost: string[] = [];
  /** Files that were read; a line of one that only a search has shown is not counted. */
  const had = new Set<string>();
  let steps = 0;
  const next = (messages: ChatMessage[]): Step => {
    if (++steps > MAX_STEPS) return "I could not finish this.";
    const text = everything(messages);
    for (const [name, p] of Object.entries(PROJECT)) {
      if (had.has(name) && !text.includes(p.needs)) {
        lost.push(name);
        if (!written) return [read(name as Part)];
      }
    }
    if (habit < HABITS.length) {
      const h = HABITS[habit++];
      if (typeof h === "string") had.add(h);
      return [typeof h === "string" ? read(h) : h];
    }
    if (!written) {
      written = true;
      return [
        [
          "create_new_file",
          {
            filepath: NEW_TEST,
            contents: "describe('Request output (e2e)', () => {});\n",
          },
        ],
      ];
    }
    if (!ran) {
      ran = true;
      return [["run_tests", { files: [NEW_TEST] }]];
    }
    return `The test is in ${NEW_TEST}. ${verdict}`;
  };
  return { next, lost };
}
