import { describe, expect, it } from "vitest";

import { codeNames, excerpt, focus, taskTargets } from "./relevance";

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

describe("focus", () => {
  const block = (at: number, lines: string[]) =>
    lines.map((l, i) => `${String(at + i).padStart(4)}| ${l}`);
  const cases = Array.from({ length: 12 }, (_, i) =>
    block(20 + i * 5, [
      `  it('creates a request with ${i} fields', async () => {`,
      `    const res = await create(${i});`,
      "    expect(res.status).toBe(201);",
      "  });",
      "",
    ]),
  ).flat();
  const wanted = block(90, [
    "  it('returns the supplier of the output field', async () => {",
    "    const seeded = await seeder.seedObjectField(ctx, 'supplier');",
    "    const res = await get(`/v1/requests/${seeded.requestId}`);",
    "    expect(res.status).toBe(200);",
    "  });",
    "",
  ]);
  const text = ["test/requests.spec.ts, lines 10-85", ...cases, ...wanted].join(
    "\n",
  );
  const targets = taskTargets(
    "GET /v1/requests/:id returns the output field in the correct format",
  );

  it("keeps the part the task is about whole, and one of many that are alike", () => {
    const out = focus(text, targets, [], 800);
    for (const l of wanted.slice(0, 5)) expect(out).toContain(l);
    expect(out.match(/creates a request/g)?.length ?? 0).toBeLessThanOrEqual(1);
    expect(out.length).toBeLessThanOrEqual(850);
  });

  it("keeps what the model works with, whatever the request says", () => {
    const helper = block(200, [
      "  async clearCompany(ctx: SeedContext) {",
      "    await this.wipe(ctx.company.id);",
      "  }",
      "",
    ]);
    const all = `${text}\n${helper.join("\n")}`;
    const none = taskTargets("something else");
    expect(focus(all, none, [], 400)).toBe("");
    const names = codeNames("I will call clearCompany(ctx) after the test.");
    expect(names).toEqual(["clearCompany"]);
    expect(focus(all, none, names, 400)).toContain(helper[1]);
  });

  it("keeps the beginning and the setup of a file: what is added builds on them", () => {
    const head = block(1, [
      "import { client } from './client';",
      "",
      "describe('Requests', () => {",
      "  beforeAll(async () => {",
      "    app = await createTestApp();",
      "  });",
      "",
    ]);
    const out = focus(`${head.join("\n")}\n${text}`, targets, [], 1100);
    expect(out).toContain(head[0]);
    expect(out).toContain(head[4]);
    expect(out).toContain(wanted[1]);
  });

  it("is for numbered source only", () => {
    expect(focus("repo: x\nsome output of a request", targets, [], 400)).toBe(
      "",
    );
  });
});
