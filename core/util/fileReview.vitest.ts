import { describe, expect, it } from "vitest";
import { renderReview, reviewed } from "./fileReview";
import {
  addFinding,
  createLedger,
  findFindings,
  invalidateOp,
  lostSince,
  recordChange,
  recordOp,
  recordReview,
  renderBrief,
  showReview,
  TaskLedger,
} from "./taskLedger";
import { estimateTokens } from "./tokenEstimate";

const PATH = "test/requests.e2e-spec.ts";
const outline = [
  `${PATH}: 447 lines, about 8100 tokens (estimated), version 2011d5c5. Too long to return as a whole (limit 3000), so this is its outline.`,
  "Outline: complete. Format: start-end kind name",
  "Imports: ../support/client, ../seeds/request.seed",
  "4-446 test group Requests (e2e)",
  ...Array.from(
    { length: 40 },
    (_, i) => `  ${i * 7 + 6}-${i * 7 + 11} test lists page ${i}`,
  ),
  "  359-445 test group details",
  "    360-365 test returns the details of a request",
].join("\n");
const lines = [
  "359|   describe('details', () => {",
  "360|     it('returns the details of a request', async () => {",
  "361|       const details = await client.get(`/v1/requests/${seed.id}`);",
  "362|     });",
  "[lines 359-362 of 447; version 2011d5c5]",
].join("\n");

describe("a file review", () => {
  const first = reviewed(
    undefined,
    { path: PATH, text: outline, ref: "E6" },
    "FR1",
    1,
    ["details", "requests"],
  );
  const second = reviewed(
    first,
    { path: PATH, text: lines, ref: "E7", first: 359, last: 362, total: 447 },
    "FR1",
    2,
    ["details", "requests"],
  );

  it("says which version, what is where, what was read under which id", () => {
    expect(second).toMatchObject({
      id: "FR1",
      version: "2011d5c5",
      lines: 447,
      read: [{ from: 359, to: 362, ref: "E7" }],
      imports: ["../support/client", "../seeds/request.seed"],
    });
    const text = renderReview(second);
    expect(text).toContain("read 359-362 (E7)");
    expect(text).toContain("360-365 test returns the details of a request");
    expect(text.length).toBeLessThan(500);
  });

  it("holds no source text", () => {
    expect(JSON.stringify(second)).not.toContain("client.get");
  });

  it("another version of the file starts over", () => {
    const changed = reviewed(
      second,
      {
        path: PATH,
        text: lines.replace("2011d5c5", "aaaaaaaa"),
        ref: "E9",
        first: 359,
        last: 362,
        total: 450,
      },
      "FR1",
      3,
    );
    expect(changed.version).toBe("aaaaaaaa");
    expect(changed.read).toEqual([{ from: 359, to: 362, ref: "E9" }]);
    expect(changed.declares.join()).not.toContain("lists page");
  });
});

describe("the state of a task", () => {
  const task = () =>
    createLedger({
      id: "t",
      workspace: "w",
      sessionId: "s",
      request: "Fix the output of the request details in src/details.ts",
      now: 1,
    });
  const read = (t: TaskLedger, path: string, ref: string) => {
    recordOp(
      t,
      {
        key: `read_file:${path}`,
        ref,
        tool: "read_file",
        target: path,
        status: "ok",
        summary: `${path} lines 1-90 of 90`,
        novel: true,
      },
      2,
    );
    recordReview(
      t,
      {
        path,
        text: "1| export class Details {\n2| }\n[lines 1-90 of 90; version abcdef12]",
        ref,
        first: 1,
        last: 90,
        total: 90,
      },
      [],
      2,
    );
  };

  it("stays within its limit however much is known, and loses nothing", () => {
    const t = task();
    for (let i = 0; i < 40; i++) read(t, `src/part-${i}/file-${i}.ts`, `E${i}`);
    for (let i = 0; i < 90; i++)
      addFinding(
        t,
        {
          kind: i % 9 ? "fact" : "decision",
          text: `Subject${i} zebra${i * 7} is handled by component${i * 13} in its own way`,
        },
        3,
      );
    recordChange(
      t,
      {
        op: "c1",
        tool: "multi_edit",
        files: ["src/details.ts"],
        state: "applied",
      },
      4,
    );
    const hidden = Array.from({ length: 40 }, (_, i) => `E${i}`);
    const text = renderBrief(t, false, { hidden, limit: 1000, reviews: true });
    expect(estimateTokens(text)).toBeLessThanOrEqual(1000);
    for (const kept of [
      "Goal: Fix the output",
      "Done when:",
      "Files changed: src/details.ts",
      "nothing was run",
      "Next: ",
    ])
      expect(text).toContain(kept);
    // the latest decisions are the last to go
    expect(text).toContain("Subject81");
    expect(text).toMatch(/\(\d+ more: get_task_state facts=/);
    expect(t.findings.length + t.archive.length).toBe(90);
    expect(findFindings(t, "zebra7")[0].text).toContain("Subject1 ");
    expect(findFindings(t, "F2").map((f) => f.id)).toEqual(["F2"]);
  });

  it("files are listed once their text is gone, not while it is there", () => {
    const t = task();
    read(t, "src/details.ts", "E1");
    const there = renderBrief(t, false, {
      reviews: true,
      present: new Set(["E1"]),
    });
    expect(there).not.toContain("not in this conversation any more");
    expect(there).toContain("E1 read src/details.ts lines 1-90");
    const gone = renderBrief(t, false, { reviews: true, hidden: ["E1"] });
    expect(gone).toContain("their text is not in this conversation any more");
    expect(gone).toContain("- FR1 src/details.ts (90 lines, version abcdef12)");
    expect(gone).not.toContain("E1 read src/details.ts");
  });

  it("a change makes the review stale, what rests on it is marked", () => {
    const t = task();
    read(t, "src/other.ts", "E1");
    addFinding(
      t,
      { kind: "fact", text: "src/other.ts converts the value (E1)" },
      3,
    );
    invalidateOp(t, "read_file:src/other.ts", "the file changed", 4);
    expect(showReview(t, t.reviews[0])).toContain(
      "STALE, the file changed: line numbers may have moved",
    );
    expect(renderBrief(t)).toContain("[check again, E1: the file changed]");
  });

  it("a state that lost what was done is recognised", () => {
    const t = task();
    read(t, "src/details.ts", "E1");
    recordChange(
      t,
      {
        op: "c1",
        tool: "multi_edit",
        files: ["src/details.ts"],
        state: "applied",
      },
      4,
    );
    const copy = (): TaskLedger => JSON.parse(JSON.stringify(t));
    expect(lostSince(t, copy())).toBeUndefined();
    expect(lostSince(t, { ...copy(), changes: [] })).toContain("changes");
    expect(lostSince(t, { ...copy(), reviews: [] })).toContain("files");
    expect(lostSince(t, { ...copy(), request: "other" })).toContain("request");
    expect(lostSince(t, { ...copy(), criteria: [] })).toContain("criteria");
  });
});
