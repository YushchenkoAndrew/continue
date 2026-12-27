import { describe, expect, it } from "vitest";

import { symbolIndex } from "../../tools/symbols/SymbolIndexService";

import { planReplaceSymbol, relocateSymbol, symbolIdentity } from "./placement";
import { applyResolved, createProposal, resolveProposal } from "./proposal";

const ide: any = new Proxy(
  {},
  {
    get: () => async () => {
      throw new Error("no ide");
    },
  },
);
const URI = "file:///relocate.ts";

async function index(text: string) {
  symbolIndex.invalidate(URI);
  return (await symbolIndex.load(ide, URI, text)).index;
}

const BASE = `class S {
  first() {
    return 1;
  }

  second() {
    return 2;
  }
}
`;

/** Choose `name` in BASE, then find it again in `edited`. */
async function relocate(name: string, edited: string, sameSource = true) {
  const before = await index(BASE);
  const node = before.all.find((n) => n.qualifiedName === name)!;
  const identity = symbolIdentity(BASE, before, node);
  const after = await index(edited);
  return {
    after,
    result: relocateSymbol(identity, edited, after, { sameSource }),
  };
}

describe("finding a chosen symbol again after the file changed", () => {
  it("follows it when lines are added above, and replaces the right lines", async () => {
    const edited = "// one\n// two\n" + BASE;
    const { after, result } = await relocate("S.second", edited);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const planned: any = planReplaceSymbol(
      edited,
      after,
      result.node,
      "second() {\n  return 3;\n}",
    );
    const p = createProposal(edited, {
      uri: URI,
      version: 2,
      kind: "replace-symbol",
      changes: [planned.change],
    });
    const r: any = resolveProposal(p, edited, 2);
    expect(applyResolved(edited, r.changes)).toBe(
      edited.replace("return 2;", "return 3;"),
    );
  });

  it("refuses to replace a symbol that was edited", async () => {
    const edited = BASE.replace("return 2;", "return 2 + 40;");
    const { result } = await relocate("S.second", edited);
    expect(result).toEqual({
      ok: false,
      reason: "S.second was changed after you chose it",
    });
  });

  it("still allows inserting next to an edited symbol", async () => {
    const edited = BASE.replace("return 2;", "return 2 + 40;");
    const { result } = await relocate("S.second", edited, false);
    expect(result.ok).toBe(true);
  });

  it.each([
    ["deleted", BASE.replace(/\n {2}second\(\) \{\n.*\n {2}\}\n/, "")],
    ["renamed", BASE.replace("second()", "other()")],
  ])("refuses when the symbol was %s", async (_, edited) => {
    const { result } = await relocate("S.second", edited, false);
    expect(result).toEqual({
      ok: false,
      reason: "S.second no longer exists (removed or renamed)",
    });
  });

  it("keeps the right one when a different symbol of the same name appears elsewhere", async () => {
    const edited = "class T {\n  second() {\n    return 2;\n  }\n}\n\n" + BASE;
    const { result } = await relocate("S.second", edited);
    expect(result.ok && result.node.range.startLine).toBe(11);
  });

  it("refuses when an identical twin was added", async () => {
    const twin = BASE.replace(
      "  second() {\n    return 2;\n  }\n",
      "  second() {\n    return 2;\n  }\n\n  x = 1;\n\n  second() {\n    return 2;\n  }\n",
    );
    const { result } = await relocate("S.second", twin, false);
    expect(result.ok).toBe(false);
  });

  it("refuses when a second declaration of the name is added right next to it", async () => {
    // adjacent same-named declarations are read as one overload set
    const edited = BASE.replace(
      "  second() {\n",
      "  second(x: string) {}\n\n  second() {\n",
    );
    const { result } = await relocate("S.second", edited, false);
    expect(result.ok).toBe(false);
  });

  it("replaces the chosen one of two same-named functions", async () => {
    const two = `function a() {\n  return 1;\n}\nconst x = 1;\nfunction a() {\n  return 2;\n}\n`;
    const idx = await index(two);
    const second = idx.all.filter((n) => n.name === "a")[1];
    const planned: any = planReplaceSymbol(
      two,
      idx,
      second,
      "function a() {\n  return 3;\n}",
    );
    expect(planned.ok).toBe(true);
    expect(
      two.slice(0, planned.change.start) +
        planned.change.replacement +
        two.slice(planned.change.end),
    ).toBe(two.replace("return 2;", "return 3;"));
  });
});
