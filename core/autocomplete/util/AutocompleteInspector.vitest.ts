import { beforeEach, describe, expect, it } from "vitest";

import {
  AutocompleteInspector,
  renderInspectorReport,
} from "./AutocompleteInspector";

describe("AutocompleteInspector", () => {
  let insp: AutocompleteInspector;
  beforeEach(() => {
    insp = new AutocompleteInspector();
  });

  it("keeps counters even while disabled, but no per-request entries", () => {
    const t = insp.begin("abcdef123456", "typing");
    t.finish("cancelled", "newer keystroke");
    insp.begin("x", "typing").finish("debounced");
    insp.begin("y", "typing").finish("error", "boom");
    expect(insp.counters).toMatchObject({
      requests: 3,
      cancelled: 1,
      debounced: 1,
      errors: 1,
    });
    expect(insp.snapshot().entries).toHaveLength(0);
  });

  it("keeps the last entries while enabled, bounded", () => {
    insp.enabled = true;
    for (let i = 0; i < 260; i++) {
      insp.begin(`id${i}`.padEnd(8, "0"), "typing").finish("no-completion");
    }
    const { entries } = insp.snapshot();
    expect(entries).toHaveLength(200);
    expect(entries[entries.length - 1].id).toBe("id259000");
  });

  it("finishing twice records once", () => {
    insp.enabled = true;
    const t = insp.begin("aaaaaaaa", "manual");
    t.finish("no-completion");
    t.finish("cancelled");
    expect(insp.snapshot().entries).toHaveLength(1);
    expect(insp.counters.noCompletion).toBe(1);
    expect(insp.counters.cancelled).toBe(0);
  });

  it("tracks what happened after the answer: handed over, stale, accepted, no accept seen", () => {
    insp.enabled = true;
    const a = insp.begin("aaaaaaaa", "typing");
    a.finish("returned");
    insp.markReturnedToEditor("aaaaaaaa");
    insp.markAccepted("aaaaaaaa");

    const b = insp.begin("bbbbbbbb", "typing");
    b.finish("returned");
    insp.markStale("bbbbbbbb", "cursor-moved");

    const c = insp.begin("cccccccc", "typing");
    c.finish("returned");
    insp.markReturnedToEditor("cccccccc");
    insp.markNoAcceptObserved("cccccccc");

    const byId = Object.fromEntries(
      insp.snapshot().entries.map((e) => [e.id, e]),
    );
    expect(byId.aaaaaaaa).toMatchObject({
      returnedToEditor: true,
      editorFeedback: "accepted",
    });
    expect(byId.bbbbbbbb).toMatchObject({
      outcome: "stale",
      staleReason: "cursor-moved",
      returnedToEditor: false,
    });
    expect(byId.cccccccc.editorFeedback).toBe("none-observed");
    expect(insp.counters).toMatchObject({
      returned: 2,
      accepted: 1,
      staleRejected: 1,
      noAcceptObserved: 1,
    });
  });

  it("a late 'no accept' never overwrites an accept", () => {
    insp.enabled = true;
    insp.begin("aaaaaaaa", "typing").finish("returned");
    insp.markAccepted("aaaaaaaa");
    insp.markNoAcceptObserved("aaaaaaaa");
    expect(insp.snapshot().entries[0].editorFeedback).toBe("accepted");
  });
});

describe("renderInspectorReport", () => {
  it("explains each kind of outcome and never claims a suggestion was displayed", () => {
    const insp = new AutocompleteInspector();
    insp.enabled = true;
    const mk = (id: string, f: (t: ReturnType<typeof insp.begin>) => void) => {
      const t = insp.begin(id, "typing");
      f(t);
    };
    mk("11111111", (t) => {
      t.set({
        strategy: "member",
        profile: "fast",
        completionChars: 12,
        completionLines: 1,
      });
      t.source({ name: "rootPath", status: "skipped", reason: "profile fast" });
      t.source({ name: "imports", status: "timeout" });
      t.finish("returned");
    });
    insp.markReturnedToEditor("11111111");
    mk("22222222", (t) => t.finish("discarded", "extreme-repetition"));
    mk("33333333", (t) =>
      t.finish("no-completion", "model returned an empty answer"),
    );
    mk("44444444", (t) => t.finish("debounced"));
    const report = renderInspectorReport(insp.snapshot());
    expect(report).toContain("handed to VS Code (display not observable)");
    expect(report).toContain("answer was discarded: extreme-repetition");
    expect(report).toContain("model returned nothing usable");
    expect(report).toContain("superseded by a newer keystroke");
    expect(report).toContain("rootPath skipped [profile fast]");
    expect(report).toContain("imports timeout");
    expect(report.toLowerCase()).not.toMatch(
      /\bdisplayed to the user\b|\bwas shown\b/,
    );
  });

  it("includes cache statistics", () => {
    const insp = new AutocompleteInspector();
    const report = renderInspectorReport(insp.snapshot(), {
      entries: 4,
      hits: 3,
      misses: 1,
      expired: 0,
      evicted: 0,
      approxBytes: 2048,
    });
    expect(report).toContain("hits: 3 (75%)");
    expect(report).toContain("2.0 KB");
  });
});
