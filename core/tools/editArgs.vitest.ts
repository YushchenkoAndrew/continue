import { describe, expect, it } from "vitest";
import { IDE } from "..";
import { planPatchFromIde } from "../edit/applyPatch/planFromIde";
import {
  applyInsertLines,
  applyReplaceLines,
} from "../edit/lineEdits/lineEdits";
import { validateMultiEdit } from "../edit/searchAndReplace/multiEditValidation";
import {
  executeFindAndReplace,
  executeMultiFindAndReplace,
} from "../edit/searchAndReplace/performReplace";
import { resolveEditPath } from "../edit/resolveEditPath";
import { multiEditTool } from "./definitions/multiEdit";
import { normalizeEditArgs } from "./editArgs";

const FILE = `export function sum(a: number, b: number) {
  const total = a + b;
  return total;
}

export function twice(a: number) {
  return a * 2;
}
`;

function ideWith(files: Record<string, string>) {
  const root = "file:///work/my%20app";
  const uri = (p: string) => `${root}/${p}`;
  return {
    getWorkspaceDirs: async () => [root],
    fileExists: async (u: string) =>
      Object.keys(files).some((f) => uri(f) === u),
    readFile: async (u: string) =>
      files[Object.keys(files).find((f) => uri(f) === u)!],
    getFileResults: async (pattern: string) =>
      Object.keys(files).filter((f) => f.endsWith(pattern.replace("**/", ""))),
  } as unknown as IDE;
}
const ide = ideWith({
  "src/a.ts": FILE,
  "src/empty.ts": "",
  "lib/deep/util.ts": "x\n",
});

describe("the arguments of the edit tools in one spelling", () => {
  it("knows the names other tools use", () => {
    expect(
      normalizeEditArgs("edit_existing_file_find", { a: 1 }),
      "other tools are left alone",
    ).toEqual({ a: 1 });
    expect(
      normalizeEditArgs("multi_edit", {
        file_path: "a.ts",
        edits: [{ oldString: "a", newString: "b", replaceAll: "true" }],
      }),
    ).toEqual({
      filepath: "a.ts",
      edits: [{ old_string: "a", new_string: "b", replace_all: true }],
    });
    expect(
      normalizeEditArgs("replace_lines", {
        path: "a.ts",
        start_line: 1,
        end_line: 2,
        content: "x",
      }),
    ).toEqual({ filepath: "a.ts", startLine: 1, endLine: 2, newText: "x" });
    expect(
      normalizeEditArgs("create_new_file", { path: "a.ts", content: "" }),
    ).toEqual({ filepath: "a.ts", contents: "" });
  });

  it("reads edits written as text, as one object, or without a list", () => {
    const want = {
      filepath: "a.ts",
      edits: [{ old_string: "a", new_string: "b" }],
    };
    const e = { old_string: "a", new_string: "b" };
    for (const args of [
      { filepath: "a.ts", edits: JSON.stringify([e]) },
      { filepath: "a.ts", edits: e },
      { filepath: "a.ts", edits: [JSON.stringify(e)] },
      { filepath: "a.ts", ...e },
      { arguments: { filepath: "a.ts", edits: [e] } },
    ])
      expect(normalizeEditArgs("multi_edit", args)).toEqual(want);
  });

  it("gives a patch its documented form, and leaves one it cannot read as it is", () => {
    const { patch } = normalizeEditArgs("apply_patch", {
      patch: "*** Update File: a.ts\n@@\n-a\n+b",
    });
    expect(patch).toBe(
      "*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b\n*** End Patch",
    );
    expect(normalizeEditArgs("apply_patch", { patch })).toEqual({ patch });
    expect(
      normalizeEditArgs("apply_patch", {
        filepath: "a.ts",
        diff: ["@@", "-a", "+b"],
      }).patch,
    ).toBe(patch);
    expect(normalizeEditArgs("apply_patch", { patch: "nothing" }).patch).toBe(
      "nothing",
    );
  });

  it("never invents a value", () => {
    expect(normalizeEditArgs("replace_lines", { filepath: "a" })).toEqual({
      filepath: "a",
    });
    expect(normalizeEditArgs("multi_edit", undefined)).toEqual({});
  });
});

describe("paths", () => {
  it("finds the file for every way to write its path, inside the workspace only", async () => {
    for (const p of [
      "src/a.ts",
      "./src/a.ts",
      "/work/my app/src/a.ts",
      "file:///work/my%20app/src/a.ts",
      "/src/a.ts",
      "`src/a.ts`",
    ])
      expect(await resolveEditPath(p, ide), p).toEqual({
        path: "src/a.ts",
        uri: "file:///work/my%20app/src/a.ts",
      });
    for (const p of ["../x.ts", "/etc/passwd", "src/../../x"])
      expect((await resolveEditPath(p, ide)).outside, p).toBe(true);
  });

  it("names the file that was probably meant, and does not take it", async () => {
    await expect(
      multiEditTool.preprocessArgs!(
        { filepath: "util.ts", edits: [{ old_string: "x", new_string: "y" }] },
        { ide },
      ),
    ).rejects.toThrow(
      /util\.ts does not exist\. util\.ts is at: lib\/deep\/util\.ts/,
    );
  });
});

describe("patches over several files", () => {
  it("adds, updates and fills an empty file", async () => {
    const plan = await planPatchFromIde(
      "*** Add File: src/new.ts\n+one\n*** Update File: ./src/a.ts\n@@\n-  return a * 2;\n+  return 2 * a;\n*** Add File: src/empty.ts\n+two\n*** Update File: src/other.ts\n@@\n+three\n",
      ide,
    );
    expect(
      plan.map((p) => [p.path, p.isNew, p.content.split("\n").length]),
    ).toEqual([
      ["src/new.ts", true, 2],
      ["src/a.ts", false, FILE.split("\n").length],
      ["src/empty.ts", false, 2],
      ["src/other.ts", true, 2],
    ]);
  });

  it("changes nothing when one part does not fit, and says which parts do", async () => {
    await expect(
      planPatchFromIde(
        "*** Update File: src/a.ts\n@@\n-  return a * 2;\n+  return 2 * a;\n*** Update File: src/nope.ts\n@@\n-a\n+b\n",
        ide,
      ),
    ).rejects.toThrow(
      /Nothing was changed[\s\S]*nope\.ts does not exist[\s\S]*src\/a\.ts\) fits/,
    );
  });

  it("asks the check before it reads a file, with the path as it is in the workspace", async () => {
    const seen: string[] = [];
    await expect(
      planPatchFromIde(
        "*** Update File: /work/my app/src/a.ts\n@@\n-x\n+y\n",
        ide,
        (p) => {
          seen.push(p);
          throw new Error("not this one");
        },
      ),
    ).rejects.toThrow("not this one");
    expect(seen).toEqual(["src/a.ts"]);
  });

  it("says that everything is there already", async () => {
    await expect(
      planPatchFromIde(
        `*** Add File: src/a.ts\n${FILE.trimEnd()
          .split("\n")
          .map((l) => `+${l}`)
          .join("\n")}\n`,
        ide,
      ),
    ).rejects.toThrow(/Nothing to do[\s\S]*go on with the next step/);
  });
});

describe("replacing text", () => {
  const replace = (a: string, b: string, all = false, file = FILE) =>
    executeFindAndReplace(file, a, b, all);

  it("one exact place is one place, whatever looks like it elsewhere", () => {
    const file = "const foo = 1;\nconst Foo = 2;\nconst f oo = 3;\n";
    expect(replace("foo", "bar", false, file)).toBe(file.replace("foo", "bar"));
    // and with replace_all the same letters in another case are another name
    expect(replace("foo", "bar", true, file)).toBe(file.replace("foo", "bar"));
  });

  it("does not add a line twice when an applied edit is sent again", () => {
    const a = "  return total;";
    const b = "  log(total);\n  return total;";
    const once = replace(a, b);
    expect(() => replace(a, b, false, once)).toThrow(
      /already has new_string at line 4/,
    );
    expect(() =>
      replace("a * 2", "2 * a", false, replace("a * 2", "2 * a")),
    ).toThrow(/not in the file/);
  });

  it("does not add blank lines when only the line break at the end differs", () => {
    expect(replace("return total; \n", "return total + 0;\n")).toBe(
      FILE.replace("return total;", "return total + 0;"),
    );
  });

  it("shows the lines that are there, so that no other read is needed", () => {
    let m = "";
    try {
      replace("  const total = a - b;\n  return total;", "x");
    } catch (e) {
      m = (e as Error).message;
    }
    expect(m).toContain("2|   const total = a + b;");
    expect(m).toContain("const total = a - b;");
  });

  it("does not find text inside of a longer word", () => {
    expect(() => replace(" tot", " sum", false, "a = total;\n")).not.toThrow();
    expect(() => replace("tot \n", "sum\n", false, "a = total;\n")).toThrow(
      /not in the file/,
    );
  });

  it("names every edit that does not fit, and leaves out those that are done", () => {
    const run = (edits: any[]) => executeMultiFindAndReplace(FILE, edits);
    let m = "";
    try {
      run([
        { old_string: "nope", new_string: "a" },
        { old_string: "a * 2", new_string: "a * 3" },
        { old_string: "return", new_string: "yield" },
      ]);
    } catch (e) {
      m = (e as Error).message;
    }
    expect(m).toMatch(/Nothing was changed/);
    expect(m).toMatch(/Edit 1 of 3: old_string "nope"/);
    expect(m).toMatch(
      /Edit 3 of 3: "return" is in the file 2 times, at lines 3, 7/,
    );
    expect(m).toMatch(/The other edits fit/);
    expect(
      run([
        { old_string: "a + c", new_string: "a + b;\n  return" },
        { old_string: "a * 2", new_string: "a * 3" },
      ]),
    ).toBe(FILE.replace("a * 2", "a * 3"));
    expect(() =>
      run([
        { old_string: "a * 2", new_string: "a * 3" },
        { old_string: "return a * 2", new_string: "yield" },
      ]),
    ).toThrow(/an edit before it in this call changed/);
  });

  it("an edit that changes nothing does not stop the others", () => {
    const same = { old_string: "a", new_string: "a" };
    const real = { old_string: "a", new_string: "b" };
    expect(validateMultiEdit({ edits: [same, real] }).edits).toEqual([real]);
    expect(() => validateMultiEdit({ edits: [same] })).toThrow(/different/);
  });
});

describe("edits by line number", () => {
  it("does not delete lines because the text is missing", () => {
    expect(() => applyReplaceLines(FILE, 1, 4, undefined)).toThrow(
      /newText is missing/,
    );
    expect(applyReplaceLines(FILE, 1, 5, "")).toBe(
      FILE.split("\n").slice(5).join("\n"),
    );
    expect(() => applyInsertLines(FILE, 1, undefined)).toThrow(
      /newText is missing/,
    );
  });
  it("takes a list of lines, and a range that ends one line behind the file", () => {
    expect(applyReplaceLines("a\nb\n", 2, 3, ["c", "d"])).toBe("a\nc\nd\n");
  });
  it("says when the lines are that text already", () => {
    expect(() => applyReplaceLines("a\nb\n", 2, 2, "b")).toThrow(
      /nothing is left to change/,
    );
  });
});
