import { describe, expect, it } from "vitest";

import { reportServerTimings } from "../../llm/serverTimings";

import { AutocompleteInspector, renderStats } from "./AutocompleteInspector";

describe("autocomplete statistics", () => {
  it("counts timings of autocomplete requests only, once per request", () => {
    const inspector = new AutocompleteInspector();
    const mine = new AbortController().signal;
    const chat = new AbortController().signal;
    inspector.ownRequest(mine);
    const timings = (cache_n: number, prompt_n: number, speed: number) => ({
      timings: { cache_n, prompt_n, predicted_per_second: speed },
    });
    reportServerTimings("m", "completion", timings(0, 100, 10), mine);
    reportServerTimings("m", "completion", timings(80, 20, 40), mine);
    reportServerTimings("m", "chat", timings(0, 9000, 1), chat);
    const s = inspector.summary();
    expect(s.tokensPerSecond).toBe(40);
    expect(s.promptReusePercent).toBe(80);
  });

  it("reports latency percentiles and acceptance, and says what was not observed", () => {
    const inspector = new AutocompleteInspector();
    expect(renderStats(inspector.summary())).toContain("not observed yet");
    for (let i = 1; i <= 20; i++) {
      inspector.begin(`r${i}`);
      inspector.markReturnedToEditor(`r${i}`);
      inspector.recordLatency(i * 10);
    }
    inspector.markAccepted("r1");
    inspector.markAccepted("r2");
    expect(inspector.summary()).toMatchObject({
      requests: 20,
      suggestions: 20,
      accepted: 2,
      acceptancePercent: 10,
      latencyMedianMs: 100,
      latencyP95Ms: 190,
    });
    inspector.reset();
    expect(inspector.summary().latencyMedianMs).toBeUndefined();
  });
});
