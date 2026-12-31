import { expect, it } from "vitest";
import { joinLines } from "./joinLines";

it("does what the pattern did, for every way a line can end", () => {
  const parts = ["a", " ", "\n", "\t", "\r\n", "b c", ""];
  let n = 7;
  const next = () => (n = (n * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let i = 0; i < 3000; i++) {
    const s = Array.from(
      { length: Math.floor(next() * 9) },
      () => parts[Math.floor(next() * parts.length)],
    ).join("");
    expect(joinLines(s, "|"), JSON.stringify(s)).toBe(
      s.replace(/\s*\n\s*/g, "|"),
    );
  }
});
it("takes no time for a run of spaces", () => {
  const from = performance.now();
  joinLines(`a${" ".repeat(200_000)}b\nc`, " ");
  expect(performance.now() - from).toBeLessThan(200);
});
