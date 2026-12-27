import { describe, expect, it } from "vitest";

import {
  ProposalError,
  applyResolved,
  createProposal,
  inverseChanges,
  resolveProposal,
  subsetOf,
} from "./proposal";
import {
  detectEol,
  detectIndent,
  fitBlockToIndent,
  withEol,
  wrapBlock,
} from "./text";

const URI = "file:///a.ts";

function apply(
  base: string,
  specs: { start: number; end: number; replacement: string }[],
  current = base,
  version = 1,
) {
  const p = createProposal(base, {
    uri: URI,
    version: 1,
    kind: "multi",
    changes: specs,
  });
  const r = resolveProposal(p, current, version);
  return {
    p,
    r,
    out: r.status === "ready" ? applyResolved(current, r.changes) : undefined,
  };
}

describe("insert and replace on the unchanged document", () => {
  it("inserts into an empty document", () => {
    const { out } = apply("", [
      { start: 0, end: 0, replacement: "const a = 1;\n" },
    ]);
    expect(out).toBe("const a = 1;\n");
  });
  it("inserts inside a function", () => {
    const base = "function f() {\n  \n}\n";
    const at = base.indexOf("  \n") + 2;
    const { out } = apply(base, [
      { start: at, end: at, replacement: "return 1;" },
    ]);
    expect(out).toBe("function f() {\n  return 1;\n}\n");
  });
  it("replaces an expression, a function and a class", () => {
    const base =
      "const x = a + b;\nfunction f() {\n  return 1;\n}\nclass C {\n  m() {}\n}\n";
    const e = base.indexOf("a + b");
    const f0 = base.indexOf("function f");
    const f1 = base.indexOf("}\n", f0) + 1;
    const c0 = base.indexOf("class C");
    const c1 = base.indexOf("}\n}", c0) + 3;
    const { out } = apply(base, [
      { start: e, end: e + 5, replacement: "a * b" },
      { start: f0, end: f1, replacement: "function f() {\n  return 2;\n}" },
      { start: c0, end: c1, replacement: "class D {}" },
    ]);
    expect(out).toBe(
      "const x = a * b;\nfunction f() {\n  return 2;\n}\nclass D {}\n",
    );
  });
  it("rejects ranges outside the document and overlapping changes", () => {
    expect(() =>
      createProposal("abc", {
        uri: URI,
        version: 1,
        kind: "multi",
        changes: [{ start: 0, end: 9, replacement: "" }],
      }),
    ).toThrow(ProposalError);
    expect(() =>
      createProposal("abcdef", {
        uri: URI,
        version: 1,
        kind: "multi",
        changes: [
          { start: 0, end: 4, replacement: "x" },
          { start: 2, end: 5, replacement: "y" },
        ],
      }),
    ).toThrow(ProposalError);
  });
});

describe("stale edit protection", () => {
  const base = "line one\nline two\nline three\nline four\n";
  const twoStart = base.indexOf("line two");
  const spec = [{ start: twoStart, end: twoStart + 8, replacement: "LINE 2" }];

  it("keeps working when the document changed far away (version differs, text before unchanged)", () => {
    const current = base + "appended\n";
    const { r, out } = apply(base, spec, current, 2);
    expect(r.status).toBe("ready");
    if (r.status === "ready") {
      expect(r.versionChanged).toBe(true);
      expect(r.reanchored).toBe(false);
    }
    expect(out).toBe("line one\nLINE 2\nline three\nline four\nappended\n");
  });
  it("moves the change when text before it was inserted and the anchor is unique", () => {
    const current = "// header\n// more\n" + base;
    const { r, out } = apply(base, spec, current, 2);
    expect(r.status === "ready" && r.reanchored).toBe(true);
    expect(out).toBe(
      "// header\n// more\nline one\nLINE 2\nline three\nline four\n",
    );
  });
  it("is a conflict when the original text was edited", () => {
    const current = base.replace("line two", "line 2 (edited)");
    const { r } = apply(base, spec, current, 2);
    expect(r).toMatchObject({ status: "conflict", reason: "original-changed" });
  });
  it("is a conflict, never a guess, when the block now occurs twice", () => {
    const dup = "x = 1;\nx = 1;\n";
    const p = createProposal("// a\n" + dup, {
      uri: URI,
      version: 1,
      kind: "multi",
      changes: [{ start: 5, end: 11, replacement: "x = 2;" }],
    });
    // the surroundings of the first line were unique before, but both copies now look alike
    const current = "// a\n" + dup + "// a\n" + dup;
    const r = resolveProposal(p, "zzz" + current, 2);
    expect(["ambiguous-anchor", "original-changed"]).toContain(
      (r as any).reason,
    );
    expect(r.status).toBe("conflict");
  });
  it("conflicts for ambiguous anchors in repeated blocks", () => {
    const block = "if (a) {\n  run();\n}\n";
    const base2 = block;
    const start = base2.indexOf("run()");
    const p = createProposal(base2, {
      uri: URI,
      version: 1,
      kind: "multi",
      changes: [{ start, end: start + 5, replacement: "stop()" }],
    });
    const current = "// x\n" + block + block;
    const r = resolveProposal(p, current, 2);
    expect(r).toMatchObject({ status: "conflict", reason: "ambiguous-anchor" });
  });
  it("an insertion into an empty document conflicts once the document has text", () => {
    const p = createProposal("", {
      uri: URI,
      version: 1,
      kind: "insert-at-cursor",
      changes: [{ start: 0, end: 0, replacement: "x" }],
    });
    expect(resolveProposal(p, "something", 2)).toMatchObject({
      status: "conflict",
      reason: "original-changed",
    });
  });
  it("refuses another document", () => {
    const p = createProposal("abc", {
      uri: URI,
      version: 1,
      kind: "multi",
      changes: [{ start: 0, end: 1, replacement: "x" }],
    });
    expect(resolveProposal(p, "abc", 1, { uri: "file:///b.ts" })).toMatchObject(
      { status: "conflict", reason: "different-document" },
    );
  });
});

describe("no-ops and duplicates", () => {
  it("reports no-op replacements", () => {
    const p = createProposal("hello", {
      uri: URI,
      version: 1,
      kind: "replace-range",
      changes: [{ start: 0, end: 5, replacement: "hello" }],
    });
    expect(resolveProposal(p, "hello", 1)).toMatchObject({
      status: "noop",
      why: "no-op",
    });
  });
  it("does not insert the same block twice", () => {
    const base = "function a() {}\n";
    const p = createProposal(base, {
      uri: URI,
      version: 1,
      kind: "insert-at-cursor",
      changes: [
        {
          start: base.length,
          end: base.length,
          replacement: "function b() {}\n",
        },
      ],
    });
    const once = applyResolved(
      base,
      (resolveProposal(p, base, 1) as any).changes,
    );
    expect(once).toBe("function a() {}\nfunction b() {}\n");
    const r = resolveProposal(p, once, 2);
    // the anchors changed (text after it now exists), so it is moved or refused: it must not duplicate
    if (r.status === "ready") expect(applyResolved(once, r.changes)).toBe(once);
    else expect(["noop", "conflict"]).toContain(r.status);
  });
  it("drops an already-present insertion", () => {
    const base = "a\nb\n";
    const p = createProposal(base, {
      uri: URI,
      version: 1,
      kind: "insert-at-cursor",
      changes: [{ start: 2, end: 2, replacement: "new line\n" }],
    });
    const current = "a\nnew line\nb\n";
    expect(resolveProposal(p, current, 2)).toMatchObject({
      status: "noop",
      why: "already-present",
    });
  });
});

describe("line endings, tabs and subsets", () => {
  it("writes the document's line ending into multi-line replacements (CRLF)", () => {
    const base = "a\r\nb\r\n";
    const { out } = apply(base, [{ start: 3, end: 4, replacement: "x\ny" }]);
    expect(out).toBe("a\r\nx\r\ny\r\n");
    expect(detectEol(out!)).toBe("\r\n");
  });
  it("keeps LF documents LF", () => {
    expect(withEol("a\r\nb", "\n")).toBe("a\nb");
  });
  it("applies a chosen subset of the changes (per-hunk accept)", () => {
    const base = "one\ntwo\nthree\n";
    const p = createProposal(base, {
      uri: URI,
      version: 1,
      kind: "patch",
      changes: [
        { start: 0, end: 3, replacement: "1" },
        { start: 8, end: 13, replacement: "3" },
      ],
    });
    const r = resolveProposal(subsetOf(p, ["c1"]), base, 1) as any;
    expect(applyResolved(base, r.changes)).toBe("one\ntwo\n3\n");
  });
  it("builds changes that undo an applied proposal", () => {
    const base = "alpha beta gamma";
    const p = createProposal(base, {
      uri: URI,
      version: 1,
      kind: "multi",
      changes: [
        { start: 0, end: 5, replacement: "A" },
        { start: 11, end: 16, replacement: "GAMMA!!" },
      ],
    });
    const r = resolveProposal(p, base, 1) as any;
    const after = applyResolved(base, r.changes);
    const undo = inverseChanges(base, r.changes);
    const p2 = createProposal(after, {
      uri: URI,
      version: 2,
      kind: "multi",
      changes: undo,
    });
    const r2 = resolveProposal(p2, after, 2) as any;
    expect(applyResolved(after, r2.changes)).toBe(base);
  });
});

describe("indentation helpers", () => {
  it("detects tabs and spaces", () => {
    expect(detectIndent("a\n\tb\n\t\tc\n").unit).toBe("\t");
    expect(detectIndent("a\n  b\n    c\n  d\n").unit).toBe("  ");
    expect(detectIndent("a\n    b\n        c\n").unit).toBe("    ");
  });
  it("re-indents a block to the target line", () => {
    const out = fitBlockToIndent("if (x) {\n  y();\n}", {
      targetIndent: "    ",
      startsMidLine: false,
      docUnit: "  ",
    });
    expect(out).toBe("    if (x) {\n      y();\n    }");
  });
  it("does not indent the first line when it starts mid-line", () => {
    const out = fitBlockToIndent("f(\n  1,\n)", {
      targetIndent: "  ",
      startsMidLine: true,
      docUnit: "  ",
    });
    expect(out).toBe("f(\n    1,\n  )");
  });
  it("converts 4-space blocks to tabs and leaves mixed blocks alone", () => {
    expect(
      fitBlockToIndent("a {\n    b\n        c\n}", {
        targetIndent: "",
        startsMidLine: false,
        docUnit: "\t",
      }),
    ).toBe("a {\n\tb\n\t\tc\n}");
    const mixed = "a\n \tb";
    expect(
      fitBlockToIndent(mixed, {
        targetIndent: "",
        startsMidLine: false,
        docUnit: "\t",
      }),
    ).toBe(mixed);
  });
  it("wraps a block and keeps empty lines empty", () => {
    expect(
      wrapBlock("  a();\n\n  b();", {
        open: "try {",
        close: "} catch (e) {}",
        unit: "  ",
      }),
    ).toBe("  try {\n    a();\n\n    b();\n  } catch (e) {}");
  });
});
