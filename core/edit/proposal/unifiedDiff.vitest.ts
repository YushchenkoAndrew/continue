import { describe, expect, it } from "vitest";

import { applyResolved, createProposal, resolveProposal } from "./proposal";
import {
  DiffParseError,
  newFileText,
  parseUnifiedDiff,
  planHunks,
} from "./unifiedDiff";

function applyDiff(text: string, diff: string, only?: number[]) {
  const [file] = parseUnifiedDiff(diff);
  const plans = planHunks(file, text);
  const changes = plans.flatMap((p) =>
    p.result.status === "ready" && (!only || only.includes(p.index))
      ? [p.result.change]
      : [],
  );
  const prop = createProposal(text, {
    uri: "file:///x",
    version: 1,
    kind: "patch",
    changes,
  });
  const r = resolveProposal(prop, text, 1);
  return {
    plans,
    out: r.status === "ready" ? applyResolved(text, r.changes) : text,
  };
}

const FILE = "a\nb\nc\nd\ne\nf\ng\nh\n";

describe("unified diff", () => {
  it("applies several hunks", () => {
    const diff =
      "--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n@@ -6,3 +6,3 @@\n f\n-g\n+G\n h\n";
    expect(applyDiff(FILE, diff).out).toBe("a\nB\nc\nd\ne\nf\nG\nh\n");
  });
  it("accepts one hunk and leaves the other", () => {
    const diff =
      "--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n@@ -6,3 +6,3 @@\n f\n-g\n+G\n h\n";
    expect(applyDiff(FILE, diff, [1]).out).toBe("a\nb\nc\nd\ne\nf\nG\nh\n");
  });
  it("finds a hunk although the line numbers are wrong", () => {
    const diff = "--- a/x\n+++ b/x\n@@ -40,2 +40,2 @@\n e\n-f\n+F\n";
    expect(applyDiff(FILE, diff).out).toBe("a\nb\nc\nd\ne\nF\ng\nh\n");
  });
  it("uses the header line only to choose between identical blocks", () => {
    const text = "x = 1\nreturn 0\ny = 2\nx = 1\nreturn 0\n";
    const near2 = applyDiff(
      text,
      "--- a/x\n+++ b/x\n@@ -4,2 +4,2 @@\n x = 1\n-return 0\n+return 1\n",
    );
    expect(near2.out).toBe("x = 1\nreturn 0\ny = 2\nx = 1\nreturn 1\n");
    const wrongHint = applyDiff(
      text,
      "--- a/x\n+++ b/x\n@@ -3,2 +3,2 @@\n x = 1\n-return 0\n+return 1\n",
    );
    expect(wrongHint.plans[0].result.status).toBe("ambiguous");
    expect(wrongHint.out).toBe(text);
  });
  it("reports hunks that are not found or already applied, and changes nothing for them", () => {
    const miss = applyDiff(
      FILE,
      "--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n a\n-zzz\n+Z\n",
    );
    expect(miss.plans[0].result.status).toBe("not-found");
    const done = applyDiff(
      "a\nB\nc\n",
      "--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n",
    );
    expect(done.plans[0].result.status).toBe("already-applied");
  });
  it("handles whitespace-only changes, deletion of lines, and empty results", () => {
    expect(
      applyDiff(
        "a\n  b\nc\n",
        "--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n a\n-  b\n+    b\n c\n",
      ).out,
    ).toBe("a\n    b\nc\n");
    expect(
      applyDiff("a\nb\nc\n", "--- a/x\n+++ b/x\n@@ -1,3 +1,2 @@\n a\n-b\n c\n")
        .out,
    ).toBe("a\nc\n");
    expect(
      applyDiff("a\nb\n", "--- a/x\n+++ b/x\n@@ -1,2 +0,0 @@\n-a\n-b\n").out,
    ).toBe("");
  });
  it("keeps CRLF and a missing final newline", () => {
    expect(
      applyDiff(
        "a\r\nb\r\nc\r\n",
        "--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n",
      ).out,
    ).toBe("a\r\nB\r\nc\r\n");
    expect(
      applyDiff(
        "a\nb",
        "--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n a\n-b\n+B\n\\ No newline at end of file\n",
      ).out,
    ).toBe("a\nB");
  });
  it("detects overlapping hunks", () => {
    const diff =
      "--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n@@ -2,3 +2,3 @@\n b\n-c\n+C\n d\n";
    const plans = planHunks(parseUnifiedDiff(diff)[0], FILE);
    expect(plans.map((p) => p.result.status)).toEqual(["ready", "overlap"]);
  });
  it("parses new and deleted files and refuses non-diffs", () => {
    const [created] = parseUnifiedDiff(
      "--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1,2 @@\n+one\n+two\n",
    );
    expect(created.oldPath).toBeUndefined();
    expect(created.newPath).toBe("new.ts");
    expect(newFileText(created)).toBe("one\ntwo\n");
    const [deleted] = parseUnifiedDiff(
      "--- a/old.ts\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-gone\n",
    );
    expect(deleted.newPath).toBeUndefined();
    expect(() => parseUnifiedDiff("hello world")).toThrow(DiffParseError);
  });
});
