import { beforeEach, describe, expect, it } from "vitest";
import {
  filterToolsByRelevance,
  gitToolsWanted,
  mentionsGit,
  resetToolRelevance,
  usesGitContext,
} from "./toolRelevance";

beforeEach(resetToolRelevance);

describe("toolRelevance", () => {
  it("detects Git conversations without matching ordinary coding requests", () => {
    for (const t of [
      "what changed since yesterday?",
      "show the git log",
      "who wrote this function",
      "/report since 2026-12-01",
      "write a report of this week",
      "diff main against this branch",
      "blame line 40",
    ]) {
      expect(mentionsGit(t), t).toBe(true);
    }
    for (const t of [
      "fix the TypeScript error in the supplier DTO",
      "add a field to the entity and a migration",
      "explain how the router works",
      "rename the function and update callers",
    ]) {
      expect(mentionsGit(t), t).toBe(false);
    }
  });

  it("recognises history questions that never say git", () => {
    for (const t of [
      "who last changed the retry logic?",
      "when was this endpoint added?",
      "what did we ship this week",
      "what have we done on the supplier module",
      "show the recent changes to auth",
      "which change introduced this regression",
      "summarise the history of this file",
      "write release notes for this sprint",
      "when did this break",
    ]) {
      expect(mentionsGit(t), t).toBe(true);
    }
  });

  it("an @git / @commits / @diff context item turns the tools on without any keyword", () => {
    expect(usesGitContext(["File", "Git"])).toBe(true);
    expect(usesGitContext(["commits"])).toBe(true);
    expect(usesGitContext(["File", "Terminal"])).toBe(false);
    expect(gitToolsWanted("c1", "go on", [], ["Git"])).toBe(true);
    expect(gitToolsWanted("c2", "go on", [], ["File"])).toBe(false);
  });

  it("is sticky for a session so the tool list changes at most once", () => {
    expect(gitToolsWanted("s1", "fix the bug", [])).toBe(false);
    expect(gitToolsWanted("s1", "what changed since monday", [])).toBe(true);
    expect(gitToolsWanted("s1", "now fix the bug", [])).toBe(true);
    expect(gitToolsWanted("s2", "now fix the bug", [])).toBe(false);
  });

  it("stays on when Git tools were already used in the conversation", () => {
    expect(gitToolsWanted("s3", "continue", ["read_file", "git_log"])).toBe(
      true,
    );
  });

  it("filters only the Git tools", () => {
    const tools = [
      { function: { name: "read_file" } },
      { function: { name: "git_log" } },
      { function: { name: "grep_search" } },
    ];
    expect(
      filterToolsByRelevance(tools, false).map((t) => t.function.name),
    ).toEqual(["read_file", "grep_search"]);
    expect(filterToolsByRelevance(tools, true)).toHaveLength(3);
  });
});
