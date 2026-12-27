import { afterEach, describe, expect, it } from "vitest";

import {
  ModelActivity,
  formatModelStatus,
  onModelActivity,
  trackModelActivity,
} from "./modelActivity";

const seen: ModelActivity[] = [];
let off: () => void;
const listen = () => {
  off = onModelActivity((a) => seen.push(a));
};
afterEach(() => {
  off?.();
  seen.length = 0;
});

const phases = () => seen.map((a) => a.phase);
const who = { model: "m", apiBase: "http://localhost:1" };

async function* source(fail?: Error, closed: { yes?: boolean } = {}) {
  try {
    yield 1;
    if (fail) throw fail;
    yield 2;
    return "log";
  } finally {
    closed.yes = true;
  }
}

describe("model activity", () => {
  it("passes chunks and the return value through", async () => {
    listen();
    const gen = trackModelActivity(who, new AbortController().signal, source());
    expect([
      (await gen.next()).value,
      (await gen.next()).value,
      (await gen.next()).value,
    ]).toEqual([1, 2, "log"]);
    expect(phases()).toEqual(["waiting", "streaming", "ok"]);
  });

  it("reports a failure with its message, and rethrows", async () => {
    listen();
    const gen = trackModelActivity(
      who,
      new AbortController().signal,
      source(new Error("boom")),
    );
    await gen.next();
    await expect(gen.next()).rejects.toThrow("boom");
    expect(seen.at(-1)).toMatchObject({ phase: "error", error: "boom" });
  });

  it("closes the request when the consumer stops early", async () => {
    listen();
    const closed: { yes?: boolean } = {};
    for await (const _ of trackModelActivity(
      who,
      new AbortController().signal,
      source(undefined, closed),
    )) {
      break;
    }
    expect(closed.yes).toBe(true);
    expect(phases()).toEqual(["waiting", "streaming", "cancelled"]);
  });

  it("formats the status bar", () => {
    expect(
      formatModelStatus({ name: "g", phase: "ok", tokensPerSecond: 21.6 }).text,
    ).toBe("$(hubot) g · 22 tok/s");
    expect(formatModelStatus({ name: "g", phase: "waiting" }).text).toContain(
      "loading~spin",
    );
    expect(formatModelStatus({ name: "g", phase: "error" }).text).toContain(
      "$(error)",
    );
    expect(formatModelStatus({ name: "g" }).text).toBe("$(hubot) g");
  });
});
