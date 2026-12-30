import { expect, it } from "vitest";
import { applyTextEdits } from "./textEdits";

const e = (l: number, c: number, el: number, ec: number, newText: string) => ({
  filepath: "file:///a.ts",
  line: l,
  character: c,
  endLine: el,
  endCharacter: ec,
  newText,
});

it("a column behind the end of a line is its end, not the next line", () => {
  expect(applyTextEdits("ab\ncd\n", [e(0, 0, 0, 99, "x")])).toBe("x\ncd\n");
  expect(applyTextEdits("ab\r\ncd", [e(0, 2, 0, 99, ";")])).toBe("ab;\r\ncd");
  expect(applyTextEdits("ab\ncd", [e(0, 0, 2, 0, "all")])).toBe("all");
});

it("inserts at one place keep their order; the same replacement twice is one", () => {
  expect(applyTextEdits("x", [e(0, 0, 0, 0, "a"), e(0, 0, 0, 0, "b")])).toBe(
    "abx",
  );
  expect(applyTextEdits("ab", [e(0, 0, 0, 1, "c"), e(0, 0, 0, 1, "c")])).toBe(
    "cb",
  );
});

it("overlapping edits and edits for another version are refused", () => {
  expect(() =>
    applyTextEdits("abcd", [e(0, 0, 0, 3, "x"), e(0, 2, 0, 4, "y")]),
  ).toThrow(/overlap/);
  expect(() => applyTextEdits("a\nb", [e(7, 0, 7, 1, "x")])).toThrow(
    /another version/,
  );
});
