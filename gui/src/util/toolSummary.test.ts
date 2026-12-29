import type { ContextItem, ToolCallState } from "core";
import { viewOf } from "core/util/resultView";
import { describe, expect, it } from "vitest";
import { describeActivity } from "./toolSummary";

const done = (name: string, args: object, output: ContextItem[]) =>
  describeActivity({
    toolCallId: "1",
    toolCall: {
      id: "1",
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
    status: "done",
    parsedArgs: args,
    output,
  } as ToolCallState);
const item = (content: string, description = "") => [
  { name: "r", description, content },
];

describe("what the chat shows of a call", () => {
  const search = [
    '"output" in the workspace (case ignored; ignored and generated folders left out): 240 matches in 30 files.',
    ...Array.from({ length: 30 }, (_, f) => [
      `./src/file-${f}.ts`,
      ...Array.from({ length: 8 }, (_, i) => `${i * 9 + 1}:  output_${i}`),
    ]).flat(),
  ].join("\n");

  it("a search: all matches, not those of the page the model got", () => {
    const { items } = viewOf("grep_search", item(search), {
      budget: 800,
      ref: "E2",
      byId: true,
    });
    const a = done("grep_search", { query: "output" }, items);
    expect(a.summary).toBe("Found 240 matches in 30 files");
    expect(a.sources).toEqual(["file-0.ts", "file-1.ts", "file-2.ts"]);
  });

  it("a search as other editors return it, and one without matches", () => {
    const plain = done(
      "grep_search",
      { query: "x" },
      item("./src/a.ts\n  x = 1\n  y = x"),
    );
    expect(plain.summary).toBe("Found 2 matches in 1 file");
    const none = done(
      "grep_search",
      { query: "x" },
      item("The search returned no results."),
    );
    expect(none.summary).toBe("No matches");
  });

  it("a file that came as its outline is not a file of so many lines read", () => {
    const outline = done(
      "read_file",
      { filepath: "a.ts" },
      item(
        "a.ts: 447 lines, about 8100 tokens (estimated), version 12345678. Too long to return as a whole (limit 3000), so this is its outline.\n1-2 class A",
        "Outline of a.ts",
      ),
    );
    expect(outline.summary).toBe("Read the outline (447 lines)");
    const lines = done(
      "read_file",
      { filepath: "a.ts" },
      item(
        "3| a\n4| b\n[lines 3-4 of 9; version 12345678]",
        "a.ts (lines 3-4)",
      ),
    );
    expect(lines.summary).toBe("Read 2 lines");
  });
});
