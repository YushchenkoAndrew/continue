import { describe, expect, it } from "vitest";

import { excerpt, taskTargets } from "./relevance";

const REQUEST = `Create an autotest. Check that GET /v1/requests/:id returns the output field answer:
{ 'value': { 'id': 'id' } }. Follow orders.e2e-spec.ts and buildAnswer.`;

describe("taskTargets", () => {
  it("takes endpoints, names, files and the words that carry meaning", () => {
    const t = taskTargets(REQUEST);
    expect(t.endpoints).toEqual(["/v1/requests"]);
    expect(t.names).toEqual(expect.arrayContaining(["value", "buildAnswer"]));
    expect(t.files).toEqual(["orders.e2e-spec.ts"]);
    expect(t.words).toEqual(expect.arrayContaining(["output", "answer"]));
    expect(t.words).not.toContain("check");
  });
});

describe("excerpt", () => {
  const targets = taskTargets(REQUEST);
  const file = [
    "export const seed = {",
    ...Array.from({ length: 200 }, (_, i) => `  column_${i}: 'value ${i}',`),
    "  answer: { id: 'vendor' },",
    "};",
  ].map((l, i) => `${i + 1}| ${l}`);

  it("keeps the rare line that matters, not two hundred that look alike", () => {
    const out = excerpt(file.join("\n"), targets, 300);
    expect(out).toContain("202|   answer: { id: 'vendor' },");
    expect(out).toContain("…");
    expect(out.match(/column_/g)?.length ?? 0).toBeLessThanOrEqual(4);
    expect(out.length).toBeLessThan(400);
  });

  it("is the same every time, in the order of the text, and bounded", () => {
    const out = excerpt(file.join("\n"), targets, 300);
    expect(excerpt(file.join("\n"), targets, 300)).toBe(out);
    const numbers = [...out.matchAll(/^(\d+)\|/gm)].map((m) => Number(m[1]));
    expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
    expect(excerpt("nothing of interest\n".repeat(50), targets, 300)).toBe("");
  });
});
