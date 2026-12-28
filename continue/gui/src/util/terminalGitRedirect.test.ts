import { getBaseToolDefinitions, serializeTool } from "core/tools";
import { describe, expect, it } from "vitest";
import { terminalGitRedirect } from "./terminalGitRedirect";

const tools = getBaseToolDefinitions().map(serializeTool);
const command = "git log -5";

function history(previous: [string, string, string?][] = []): any[] {
  return [
    { message: { role: "user", content: "recent commits please" } },
    ...previous.map(([name, status, cmd], i) => ({
      message: { role: "assistant", content: "" },
      toolCallStates: [
        {
          toolCallId: `p${i}`,
          status,
          toolCall: { function: { name } },
          parsedArgs: cmd ? { command: cmd } : {},
        },
      ],
    })),
  ];
}

describe("terminalGitRedirect", () => {
  it("redirects once: the same command sent again goes through", () => {
    expect(
      terminalGitRedirect("s", history(), tools, "now", command),
    ).toBeDefined();
    expect(
      terminalGitRedirect(
        "s",
        history([["run_terminal_command", "errored", command]]),
        tools,
        "now",
        command,
      ),
    ).toBeUndefined();
  });

  it("steps aside after a Git tool failed", () => {
    expect(
      terminalGitRedirect(
        "s",
        history([["git_log", "errored"]]),
        tools,
        "now",
        command,
      ),
    ).toBeUndefined();
  });

  it("steps aside when the native tool is not offered", () => {
    expect(
      terminalGitRedirect(
        "s",
        history(),
        tools.filter((t) => t.function.name !== "git_log"),
        "now",
        command,
      ),
    ).toBeUndefined();
  });
});
