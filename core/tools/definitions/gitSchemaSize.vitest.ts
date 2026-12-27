import { describe, expect, it } from "vitest";
import {
  gitBlameTool,
  gitChangedFilesTool,
  gitDiffTool,
  gitFileHistoryTool,
  gitLogTool,
  gitSearchCommitsTool,
  gitShowTool,
  gitStatusTool,
} from "./git";

const TOOLS = [
  gitStatusTool,
  gitLogTool,
  gitShowTool,
  gitDiffTool,
  gitFileHistoryTool,
  gitBlameTool,
  gitChangedFilesTool,
  gitSearchCommitsTool,
];

/** What the model server receives for the tools: the OpenAI-style function definitions. */
const wire = (t: unknown) =>
  JSON.stringify({ type: "function", function: (t as any).function });

describe("size of the Git tool definitions in every request that includes them", () => {
  it("stays within a budget (they are sent on every step once Git is part of the conversation)", () => {
    const sizes = TOOLS.map((t) => wire(t).length);
    const total = sizes.reduce((a, b) => a + b, 0);
    console.log(
      `GITSCHEMA chars per tool: ${sizes.join(",")}; total ${total} chars (~${Math.round(total / 3.6)} tokens at 3.6 chars/token)`,
    );
    expect(total).toBeLessThan(6500);
    for (const s of sizes) expect(s).toBeLessThan(1100);
  });
});
