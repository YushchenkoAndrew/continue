import { describe, expect, it } from "vitest";
import {
  AlreadyApplied,
  formatPatch,
  parsePatch,
  patchPaths,
  PatchError,
  planUpdate,
} from "./applyPatch";

const FILE = `import { a } from "./a";
import { b } from "./b";

export function first(x: number) {
  const y = x + 1;
  return y;
}

export function second(x: number) {
  const y = x + 2;
  if (y > 3) {
    log("big");
  }
  return y;
}
`;

/** Applies a patch for FILE and gives the text. */
function apply(patch: string, file = FILE, path?: string): string {
  const files = parsePatch(patch, path);
  expect(files).toHaveLength(1);
  const [f] = files;
  if (f.kind !== "update") throw new Error("expected an update");
  return planUpdate(file, f.hunks, f.path).content;
}

const failure = (patch: string, file = FILE): string => {
  try {
    apply(patch, file);
  } catch (e) {
    expect(e).toBeInstanceOf(PatchError);
    return (e as Error).message;
  }
  throw new Error("the patch was applied");
};

const WANT = FILE.replace(`log("big");`, `log("large");`);
const BODY = `@@ export function second
   if (y > 3) {
-    log("big");
+    log("large");
   }`;

describe("what models write instead of the documented format", () => {
  const variants: Record<string, string> = {
    documented: `*** Begin Patch\n*** Update File: src/f.ts\n${BODY}\n*** End Patch`,
    "no first line (the reported case)": `*** Update File: src/f.ts\n${BODY}\n*** End Patch`,
    "no last line": `*** Begin Patch\n*** Update File: src/f.ts\n${BODY}`,
    "neither of them": `*** Update File: src/f.ts\n${BODY}\n`,
    "in a code fence": `\`\`\`diff\n*** Begin Patch\n*** Update File: src/f.ts\n${BODY}\n*** End Patch\n\`\`\``,
    "in a code fence without the end line": `\`\`\`\n*** Update File: src/f.ts\n${BODY}\n\`\`\`\n`,
    "with words around it": `Here is the patch:\n\n*** Begin Patch\n*** Update File: src/f.ts\n${BODY}\n*** End Patch\nThis changes the text.`,
    "as a shell command": `apply_patch <<'EOF'\n*** Begin Patch\n*** Update File: src/f.ts\n${BODY}\n*** End Patch\nEOF`,
    "as a shell command without the end line": `apply_patch <<'EOF'\n*** Update File: src/f.ts\n${BODY}\nEOF`,
    "other words in the headings": `***Begin Patch***\n*** Modify File: \`src/f.ts\`\n${BODY}\n*** End of Patch`,
    "headings without stars": `Update File: src/f.ts\n${BODY}\n`,
    "indented as a whole":
      `*** Begin Patch\n*** Update File: src/f.ts\n${BODY}\n*** End Patch`
        .split("\n")
        .map((l) => `    ${l}`)
        .join("\n"),
    "windows line endings":
      `*** Begin Patch\n*** Update File: src/f.ts\n${BODY}\n*** End Patch`.replace(
        /\n/g,
        "\r\n",
      ),
    "escaped twice":
      `*** Begin Patch\n*** Update File: src/f.ts\n${BODY}\n*** End Patch`
        .replace(/"/g, '\\"')
        .replace(/\n/g, "\\n"),
    "unified diff": `--- a/src/f.ts\n+++ b/src/f.ts\n@@ -11,3 +11,3 @@ export function second(x: number) {\n   if (y > 3) {\n-    log("big");\n+    log("large");\n   }\n`,
    "git diff": `diff --git a/src/f.ts b/src/f.ts\nindex 83db48f..bf269f4 100644\n--- a/src/f.ts\n+++ b/src/f.ts\n@@ -11,3 +11,3 @@\n   if (y > 3) {\n-    log("big");\n+    log("large");\n   }\n\\ No newline at end of file`,
    "wrong line numbers in the diff": `--- src/f.ts\n+++ src/f.ts\n@@ -80,3 +92,9 @@\n   if (y > 3) {\n-    log("big");\n+    log("large");\n   }\n`,
    "both headings": `*** Begin Patch\n*** Update File: src/f.ts\n--- a/src/f.ts\n+++ b/src/f.ts\n@@ -11,3 +11,3 @@\n   if (y > 3) {\n-    log("big");\n+    log("large");\n   }\n*** End Patch`,
    "@@ on both sides": `*** Begin Patch\n*** Update File: src/f.ts\n@@ export function second(x: number) { @@\n-    log("big");\n+    log("large");\n*** End Patch`,
    "@@ with a line number": `*** Begin Patch\n*** Update File: src/f.ts\n@@ line 12 @@\n-    log("big");\n+    log("large");\n*** End Patch`,
    "two @@ lines for one place": `*** Begin Patch\n*** Update File: src/f.ts\n@@ export function second\n@@ if (y > 3)\n-    log("big");\n+    log("large");\n*** End Patch`,
    "@@ with a name that is not there": `*** Begin Patch\n*** Update File: src/f.ts\n@@ class Nope\n   if (y > 3) {\n-    log("big");\n+    log("large");\n   }\n*** End Patch`,
    "SEARCH/REPLACE": `*** Update File: src/f.ts\n<<<<<<< SEARCH\n  if (y > 3) {\n    log("big");\n=======\n  if (y > 3) {\n    log("large");\n>>>>>>> REPLACE\n*** End Patch`,
    "blank lines between the parts": `*** Begin Patch\n\n*** Update File: src/f.ts\n\n${BODY}\n\n\n*** End Patch\n`,
    "unchanged lines without their space": `*** Begin Patch\n*** Update File: src/f.ts\n@@\n  if (y > 3) {\n-    log("big");\n+    log("large");\n  }\n  return y;\n*** End Patch`,
    "line numbers from a read": `*** Begin Patch\n*** Update File: src/f.ts\n@@\n 11|   if (y > 3) {\n-12|     log("big");\n+12|     log("large");\n 13|   }\n*** End Patch`,
    "tabs for spaces": `*** Begin Patch\n*** Update File: src/f.ts\n@@\n \tif (y > 3) {\n-\t\tlog("big");\n+\t\tlog("large");\n \t}\n*** End Patch`,
    "less indentation": `*** Begin Patch\n*** Update File: src/f.ts\n@@\n if (y > 3) {\n-  log("big");\n+  log("large");\n }\n*** End Patch`,
    "typographic quotes in the quoted text": `*** Begin Patch\n*** Update File: src/f.ts\n@@\n-    log(“big”);\n+    log("large");\n*** End Patch`,
    "single quotes and no semicolon in the quoted text": `*** Begin Patch\n*** Update File: src/f.ts\n@@\n-    log('big')\n+    log("large");\n*** End Patch`,
    "a wrong line at the edge": `*** Begin Patch\n*** Update File: src/f.ts\n@@\n   const z = compute(x);\n   if (y > 3) {\n-    log("big");\n+    log("large");\n   }\n*** End Patch`,
    "lines left out": `*** Begin Patch\n*** Update File: src/f.ts\n@@\n export function second(x: number) {\n   // ... existing code ...\n-    log("big");\n+    log("large");\n*** End Patch`,
    "HTML entities": `*** Begin Patch\n*** Update File: src/f.ts\n@@\n   if (y &gt; 3) {\n-    log(&quot;big&quot;);\n+    log(&quot;large&quot;);\n*** End Patch`,
  };
  for (const [name, patch] of Object.entries(variants)) {
    it(name, () => {
      expect(apply(patch)).toBe(WANT);
      expect(patchPaths(patch)).toEqual(
        patch.includes("\\n") && !patch.includes("\n") ? [] : ["src/f.ts"],
      );
    });
    it(`${name}: the same after it was written in the documented format`, () => {
      expect(apply(formatPatch(parsePatch(patch)))).toBe(WANT);
    });
  }

  it("only hunks, with the file in another argument", () => {
    expect(apply(BODY, FILE, "src/f.ts")).toBe(WANT);
  });
});

describe("several places", () => {
  it("changes several places of a file, also under two headings", () => {
    const got = apply(
      `*** Begin Patch\n*** Update File: f\n@@ function first\n-  const y = x + 1;\n+  const y = x + 10;\n*** Update File: f\n@@ function second\n-  const y = x + 2;\n+  const y = x + 20;\n*** End Patch`,
    );
    expect(got).toBe(
      FILE.replace("x + 1", "x + 10").replace("x + 2", "x + 20"),
    );
  });

  it("allows unchanged lines that two hunks share", () => {
    const got = apply(
      `*** Update File: f\n@@\n-  const y = x + 2;\n+  const y = x + 20;\n   if (y > 3) {\n@@\n   if (y > 3) {\n-    log("big");\n+    log("large");\n`,
    );
    expect(got).toBe(WANT.replace("x + 2", "x + 20"));
  });

  it("allows a hunk that quotes what the one before it wrote", () => {
    const got = apply(
      `*** Update File: f\n@@\n-  const y = x + 2;\n+  const y = x + 20;\n@@\n   const y = x + 20;\n+  check(y);\n   if (y > 3) {\n`,
    );
    expect(got).toBe(FILE.replace("x + 2;", "x + 20;\n  check(y);"));
  });

  it("takes the place between its neighbours, as hunks stand in file order", () => {
    const got = apply(
      `*** Update File: f\n@@\n-export function second(x: number) {\n+export function other(x: number) {\n@@\n-  return y;\n+  return y * 2;\n`,
    );
    expect(got).toBe(
      FILE.replace("second", "other").replace(
        /return y;\n}\n$/,
        "return y * 2;\n}\n",
      ),
    );
  });

  it("uses the line number only between places far from each other", () => {
    const far = `${FILE}${"// more\n".repeat(20)}${FILE}`;
    const diff = (line: number) =>
      `--- a/f\n+++ b/f\n@@ -${line},1 +${line},1 @@\n-    log("big");\n+    log("large");\n`;
    expect(apply(diff(13), far)).toBe(far.replace("big", "large"));
    expect(failure(diff(30), far)).toContain("2 times");
    expect(
      failure(
        `--- a/f\n+++ b/f\n@@ -14,1 +14,1 @@\n-  return y;\n+  return -y;\n`,
      ),
    ).toContain("2 times");
  });

  it("does not choose between places that fit equally", () => {
    const m = failure(
      `*** Update File: f\n@@\n-  return y;\n+  return y * 2;\n`,
    );
    expect(m).toContain("2 times, at lines 6, 14");
    expect(m).toContain("14|   return y;");
  });
});

describe("only what the patch changes is changed", () => {
  it("keeps unchanged lines as they are in the file, whatever the patch quotes", () => {
    const file = "a( 1 );\n\tb('x')\nc();\n";
    expect(
      apply(`*** Update File: f\n@@\n a(1);\n b("x");\n-c();\n+d();\n`, file),
    ).toBe("a( 1 );\n\tb('x')\nd();\n");
  });

  it("keeps windows line endings, also mixed ones, and a missing last line break", () => {
    const file = "one\r\ntwo\r\nthree\nfour";
    expect(apply(`*** Update File: f\n@@\n one\n-two\n+2\n+2b\n`, file)).toBe(
      "one\r\n2\r\n2b\r\nthree\nfour",
    );
    expect(apply(`*** Update File: f\n@@\n four\n+five five\n`, file)).toBe(
      "one\r\ntwo\r\nthree\nfour\r\nfive five",
    );
  });

  it("keeps a byte order mark", () => {
    expect(
      apply(`*** Update File: f\n@@\n-one\n+uno uno\n`, "\uFEFFone\ntwo\n"),
    ).toBe("\uFEFFuno uno\ntwo\n");
  });

  it("puts added lines at the indentation of the file", () => {
    const file = "class A {\n\tm() {\n\t\treturn 1;\n\t}\n}\n";
    expect(
      apply(
        `*** Update File: f\n@@\n   m() {\n-    return 1;\n+    if (x) {\n+      return 2;\n+    }\n+    return 1;\n   }\n`,
        file,
      ),
    ).toBe(
      "class A {\n\tm() {\n\t\tif (x) {\n\t\t\treturn 2;\n\t\t}\n\t\treturn 1;\n\t}\n}\n",
    );
  });

  it("does not shift added lines when only the unchanged ones lost their space", () => {
    expect(
      apply(
        `*** Update File: f\n@@\n  if (y > 3) {\n+    warn("x");\n    log("big");\n`,
      ),
    ).toBe(FILE.replace(`    log("big");`, `    warn("x");\n    log("big");`));
  });

  it("does not take added lines for unchanged ones", () => {
    const got = apply(
      `*** Update File: f\n@@\n     log("big");\n+    more();\n\n+    evenMore();\n   }\n`,
    );
    expect(got).toBe(
      FILE.replace(
        `log("big");`,
        `log("big");\n    more();\n\n    evenMore();`,
      ),
    );
  });

  it("does not mistake a removed comment for the heading of a diff", () => {
    const sql = "-- old note\nselect 1;\n";
    expect(
      apply(
        `*** Update File: f\n@@\n--- old note\n+++ new note\n select 1;\n`,
        sql,
      ),
    ).toBe("++ new note\nselect 1;\n");
  });
});

describe("a patch that is there already", () => {
  it("is not applied a second time", () => {
    const patch = `*** Update File: f\n@@\n     log("big");\n+    more("text");\n`;
    const once = apply(patch);
    expect(() => apply(patch, once)).toThrow(AlreadyApplied);
    const replaced = `*** Update File: f\n@@\n-    log("big");\n+    log("large");\n   }\n`;
    expect(() => apply(replaced, apply(replaced))).toThrow(/already has/);
  });

  it("leaves out only the hunks that are there", () => {
    const patch = `*** Update File: f\n@@\n     log("big");\n+    more("text");\n@@ function first\n-  const y = x + 1;\n+  const y = x + 10;\n`;
    const half = FILE.replace(`log("big");`, `log("big");\n    more("text");`);
    expect(apply(patch, half)).toBe(half.replace("x + 1;", "x + 10;"));
  });
});

describe("what cannot be known is an error that helps", () => {
  it("shows the file where the quote is wrong, and what is wrong", () => {
    const m = failure(
      `*** Update File: f\n@@\n   const y = x + 2;\n-  if (y > 30) {\n+  if (y > 40) {\n     log("big");\n`,
    );
    expect(m).toContain("11|   if (y > 3) {");
    expect(m).toContain("if (y > 30) {");
    expect(m).not.toContain("*** Begin Patch");
  });

  it("asks for the line before when there are only added lines", () => {
    const m = failure(
      `*** Update File: f\n@@ export function first\n+  check(x);\n`,
    );
    expect(m).toContain("only added lines");
    expect(m).toContain("4| export function first(x: number) {");
  });

  it("names every hunk that does not fit, not only the first", () => {
    const m = failure(
      `*** Update File: f\n@@\n-nope one\n+x\n@@\n-nope two\n+y\n@@\n-    log("big");\n+    z();\n`,
    );
    expect(m).toContain("hunk 1 of 3");
    expect(m).toContain("hunk 2 of 3");
    expect(m).not.toContain("hunk 3 of 3");
  });

  it("does not put a change above the place that was named", () => {
    expect(
      failure(
        `*** Update File: f\n@@ export function second\n-  const y = x + 1;\n+  const y = x + 9;\n`,
      ),
    ).toContain("not at or below");
  });

  it("text that is no patch, no file, no change, deletion and renaming", () => {
    expect(() => parsePatch("just change it")).toThrow(
      /not a patch[\s\S]*Begin/,
    );
    expect(() => parsePatch("")).toThrow(PatchError);
    expect(() => parsePatch("@@\n-a\n+b")).toThrow(/which file/);
    expect(() => parsePatch("*** Update File: a.ts\n@@\n a\n b")).toThrow(
      /nothing to change/,
    );
    expect(() => parsePatch("*** Delete File: a.ts")).toThrow(/cannot delete/);
    expect(() =>
      parsePatch("*** Update File: a.ts\n*** Move to: b.ts\n@@\n-a\n+b"),
    ).toThrow(/cannot move/);
  });
});

describe("new files", () => {
  const lines = (p: string) => {
    const [f] = parsePatch(p);
    return f.kind === "add" ? f.lines : undefined;
  };
  it("reads them with and without the plus signs, and from a diff", () => {
    const want = ["a {", "  b", "", "}"];
    expect(lines("*** Add File: n\n+a {\n+  b\n+\n+}\n*** End Patch")).toEqual(
      want,
    );
    expect(lines("*** Add File: n\n+a {\n+  b\n\n+}\n\n*** End Patch")).toEqual(
      want,
    );
    expect(lines("*** Add File: n\na {\n  b\n\n}\n*** End Patch")).toEqual(
      want,
    );
    expect(
      lines("--- /dev/null\n+++ b/n\n@@ -0,0 +1,4 @@\n+a {\n+  b\n+\n+}\n"),
    ).toEqual(want);
  });
  it("can be empty", () => {
    expect(lines("*** Add File: n\n*** End Patch")).toEqual([]);
  });
});
