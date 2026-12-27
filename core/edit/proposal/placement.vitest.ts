import { describe, expect, it } from "vitest";

import { symbolIndex } from "../../tools/symbols/SymbolIndexService";

import { enclosingSymbol, planInsert, planReplaceSymbol } from "./placement";
import { applyResolved, createProposal, resolveProposal } from "./proposal";

// No language server: the index comes from the syntax tree alone.
const ide: any = new Proxy(
  {},
  {
    get: () => async () => {
      throw new Error("no ide");
    },
  },
);

async function index(uri: string, text: string) {
  symbolIndex.invalidate(uri);
  return (await symbolIndex.load(ide, uri, text)).index;
}

async function run(
  uri: string,
  text: string,
  planner: (idx: Awaited<ReturnType<typeof index>>) => Promise<any> | any,
) {
  const idx = await index(uri, text);
  const planned = await planner(idx);
  if (!planned.ok) return { planned, out: undefined as string | undefined };
  const p = createProposal(text, {
    uri,
    version: 1,
    kind: "multi",
    changes: [planned.change],
  });
  const r = resolveProposal(p, text, 1);
  return {
    planned,
    out: r.status === "ready" ? applyResolved(text, r.changes) : undefined,
  };
}

const TS = `import { a } from "./a";
import { b } from "./b";

export class Service {
  private x = 1;

  first() {
    return 1;
  }

  second() {
    return 2;
  }
}

export function helper(n: number) {
  return n + 1;
}
`;

describe("planInsert", () => {
  it("inserts a method at the end of a class", async () => {
    const { out } = await run("file:///t/a.ts", TS, (i) =>
      planInsert(
        TS,
        i,
        { type: "class-end", symbol: "Service" },
        "third() {\n  return 3;\n}",
        "file:///t/a.ts",
      ),
    );
    expect(out).toContain(
      "  second() {\n    return 2;\n  }\n\n  third() {\n    return 3;\n  }\n}",
    );
  });
  it("inserts before and after a function with a blank line on each side", async () => {
    const before = await run("file:///t/a.ts", TS, (i) =>
      planInsert(
        TS,
        i,
        { type: "before-symbol", symbol: "helper" },
        "function other() {}",
        "file:///t/a.ts",
      ),
    );
    expect(before.out).toContain(
      "}\n\nfunction other() {}\n\nexport function helper",
    );
    const after = await run("file:///t/a.ts", TS, (i) =>
      planInsert(
        TS,
        i,
        { type: "after-symbol", symbol: "Service.first" },
        "mid() {}",
        "file:///t/a.ts",
      ),
    );
    expect(after.out).toContain(
      "  first() {\n    return 1;\n  }\n\n  mid() {}\n\n  second()",
    );
  });
  it("adds imports after the existing ones, not twice", async () => {
    const r = await run("file:///t/a.ts", TS, (i) =>
      planInsert(
        TS,
        i,
        { type: "imports" },
        'import { c } from "./c";',
        "file:///t/a.ts",
      ),
    );
    expect(
      r.out!.startsWith(
        'import { a } from "./a";\nimport { b } from "./b";\nimport { c } from "./c";\n\nexport class',
      ),
    ).toBe(true);
    const again = await run("file:///t/a.ts", TS, (i) =>
      planInsert(
        TS,
        i,
        { type: "imports" },
        'import { a } from "./a";',
        "file:///t/a.ts",
      ),
    );
    expect(again.planned.ok).toBe(false);
  });
  it("puts imports below the package clause in Go and at the top elsewhere", async () => {
    const go = "package main\n\nfunc main() {}\n";
    const r = await run("file:///t/m.go", go, (i) =>
      planInsert(go, i, { type: "imports" }, 'import "fmt"', "file:///t/m.go"),
    );
    expect(r.out!.startsWith('package main\nimport "fmt"')).toBe(true);
  });
  it("appends at the end of a file, keeping the final newline, with CRLF", async () => {
    const crlf = TS.replace(/\n/g, "\r\n");
    const r = await run("file:///t/a.ts", crlf, (i) =>
      planInsert(
        crlf,
        i,
        { type: "file-end" },
        "export const z = 1;",
        "file:///t/a.ts",
      ),
    );
    expect(r.out!.endsWith("}\r\n\r\nexport const z = 1;\r\n")).toBe(true);
    expect(r.out!.includes("\r\n\r\n\r\n")).toBe(false);
    expect(/[^\r]\n/.test(r.out!)).toBe(false);
  });
  it("refuses an unknown or ambiguous symbol and a class insert into a function", async () => {
    const idx = await index("file:///t/a.ts", TS);
    expect(
      (
        await planInsert(
          TS,
          idx,
          { type: "before-symbol", symbol: "nope" },
          "x",
          "file:///t/a.ts",
        )
      ).ok,
    ).toBe(false);
    const f = await planInsert(
      TS,
      idx,
      { type: "class-end", symbol: "helper" },
      "x",
      "file:///t/a.ts",
    );
    expect(f.ok).toBe(false);
  });
  it("works in Python (indentation-based class)", async () => {
    const py = "class A:\n    def f(self):\n        return 1\n\nx = 1\n";
    const r = await run("file:///t/a.py", py, (i) =>
      planInsert(
        py,
        i,
        { type: "class-end", symbol: "A" },
        "def g(self):\n    return 2",
        "file:///t/a.py",
      ),
    );
    expect(r.out).toContain(
      "        return 1\n\n    def g(self):\n        return 2\n\nx = 1",
    );
  });
});

describe("planReplaceSymbol", () => {
  it("replaces a method and keeps its documentation unless the new text has its own", async () => {
    const src =
      "class A {\n  /** docs */\n  f() {\n    return 1;\n  }\n\n  g() {}\n}\n";
    const a = await run("file:///t/b.ts", src, (i) =>
      planReplaceSymbol(src, i, "A.f", "f() {\n  return 2;\n}"),
    );
    expect(a.out).toBe(
      "class A {\n  /** docs */\n  f() {\n    return 2;\n  }\n\n  g() {}\n}\n",
    );
    const b = await run("file:///t/b.ts", src, (i) =>
      planReplaceSymbol(src, i, "A.f", "/** new */\nf() {}"),
    );
    expect(b.out).toBe("class A {\n  /** new */\n  f() {}\n\n  g() {}\n}\n");
  });
  it("finds the innermost symbol at a line", async () => {
    const idx = await index("file:///t/a.ts", TS);
    expect(enclosingSymbol(idx, 8)?.qualifiedName).toBe("Service.first");
    expect(enclosingSymbol(idx, 17)?.qualifiedName).toBe("helper");
  });
});
