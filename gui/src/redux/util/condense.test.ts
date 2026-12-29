import type { ChatHistoryItem } from "core";
import { afterEach, describe, expect, it } from "vitest";
import { condense, condensedOutputs, forgetCondensed } from "./condense";

const step = (id: string, tool: string, text: string): ChatHistoryItem =>
  ({
    message: { role: "assistant", content: "" },
    contextItems: [],
    toolCallStates: [
      {
        toolCallId: id,
        status: "done",
        toolCall: {
          id,
          type: "function",
          function: { name: tool, arguments: "{}" },
        },
        parsedArgs: {},
        output: [{ name: "x", description: "", content: text }],
      },
    ],
  }) as any;
const help = {
  byId: true,
  refOf: (id: string) => id.replace(/^(\w)\d*$/, "E-$1"),
  info: (id: string) => ({ ref: id.toUpperCase(), summary: "s" }),
  excerpt: (_: string, max: number) => "k".repeat(Math.min(100, max)),
};
const long = "text ".repeat(800);
const history = [
  step("a", "read_file", long),
  step("b", "grep_search", long),
  step("c", "read_file", long),
  step("d", "read_file", long),
  step("e", "read_file", long),
];
const run = (wanted: number, needed = 0, h = history, all = false) =>
  condense("s", h, { wanted, needed }, help, new Map(), {
    protect: all ? 0 : 1,
  });
const ids = () => [...condensedOutputs("s").keys()];

afterEach(() => forgetCondensed("s"));

describe("condense", () => {
  it("starts with lookups, then the oldest reads, and stops when there is room", () => {
    expect(run(1000)).toBe(1);
    expect(ids()).toEqual(["b"]);
    run(2000);
    expect(ids()).toEqual(["b", "a", "c"]);
  });

  it("leaves the last step alone unless it does not fit by itself", () => {
    run(1e9, 1e9);
    expect(ids()).not.toContain("e");
    run(1e9, 1e9, history, true);
    expect(ids()).toContain("e");
  });

  it("keeps the lines that matter as long as there is room for them", () => {
    run(1e9, 0);
    expect(condensedOutputs("s").get("a")).toContain("kkkk");
    expect(condensedOutputs("s").get("a")).toContain('evidence="A"');
    const before = condensedOutputs("s").get("a");
    run(0);
    expect(condensedOutputs("s").get("a")).toBe(before); // the same words every time
  });

  it("of a result that was handed back later only the later one is kept", () => {
    const again = [
      ...history,
      step("a2", "read_file", long),
      step("z", "ls", "x"),
    ];
    run(1000, 0, again);
    expect(condensedOutputs("s").get("a")).toBe(
      "[E-a: the same result follows below]",
    );
  });
});
