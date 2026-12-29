import { beforeEach, expect, it } from "vitest";
import {
  forgetTokenFactors,
  requestTokens,
  serverCounted,
  tokenFactor,
  useTokenFactorOf,
} from "./tokenFactor";

beforeEach(() => {
  forgetTokenFactors();
  useTokenFactorOf("qwen");
});

it("what the template adds is added, not multiplied", () => {
  expect(requestTokens(6000)).toBe(6000);
  serverCounted({ estimated: 6100, counted: 6000 }, 8700);
  expect(requestTokens(6000)).toBe(8700);
  expect(requestTokens(20_000)).toBe(22_700);
  // nothing is known about the text yet: the difference is the template's
  expect(tokenFactor()).toBe(1);
});

it("the factor for text comes from what a request has more than the one before", () => {
  let estimated = 6000;
  for (let i = 0; i < 12; i++) {
    serverCounted({ estimated, counted: estimated }, 2700 + estimated * 1.1);
    estimated += 1000;
  }
  expect(tokenFactor()).toBeGreaterThan(1.08);
  expect(tokenFactor()).toBeLessThan(1.11);
  // a conversation that got shorter says nothing
  const before = tokenFactor();
  serverCounted({ estimated: 5000, counted: 5000 }, 9000);
  expect(tokenFactor()).toBe(before);
});

it("every model has its own, and nonsense does not count", () => {
  serverCounted({ estimated: 6000, counted: 6000 }, 90_000);
  expect(requestTokens(10_000)).toBe(18_000);
  useTokenFactorOf("gemma");
  expect(requestTokens(10_000)).toBe(10_000);
});
