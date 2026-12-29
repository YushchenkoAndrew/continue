import { beforeEach, expect, it, vi } from "vitest";
import {
  cacheReported,
  forgetStatePlaces,
  stateMessageRefused,
  statePlaceOf,
} from "./statePlace";

beforeEach(forgetStatePlaces);
const yes = async () => true;
const tell = (
  rows: [tokens: number, cached: number | undefined, state: number][],
  takes = yes,
  model = "qwen4",
  sentAs?: boolean,
) =>
  rows.reduce(
    (p, [tokens, cached, state]) =>
      p.then(() =>
        cacheReported(
          model,
          {
            tokens,
            cached,
            state,
            apart: sentAs ?? statePlaceOf(model) === "message",
          },
          takes,
        ),
      ),
    Promise.resolve(),
  );

it("moves the state when the cache stands still, as seen with Qwen4", async () => {
  await tell([
    [13440, 12848, 316],
    [15734, 12848, 383],
  ]);
  // nothing was lost yet: the first request had only its state behind that position
  expect(statePlaceOf("qwen4")).toBe("tail");
  await tell([[16244, 12848, 407]]);
  expect(statePlaceOf("qwen4")).toBe("message");
  expect(statePlaceOf("another")).toBe("tail");
  // the next one still finds the old position; then it goes on
  await tell([
    [17020, 12848, 408],
    [17281, 16600, 470],
    [17718, 16800, 497],
  ]);
  expect(statePlaceOf("qwen4")).toBe("message");
});

it("leaves it where it is when the cache follows, is lost once, or is not reported", async () => {
  const takes = vi.fn(yes);
  await tell(
    [
      [10000, 9000, 400],
      [12000, 9500, 400],
      [14000, 11500, 400],
      [9000, 5000, 400], // old results were taken out
      [10000, 8500, 400],
    ],
    takes,
  );
  await tell([
    [10000, undefined, 400],
    [12000, undefined, 400],
  ]);
  expect(takes).not.toHaveBeenCalled();
  expect(statePlaceOf("qwen4")).toBe("tail");
});

const STILL: [number, number, number][] = [
  [12000, 8000, 400],
  [13000, 8000, 400],
];

it("asks once, and stays if the template does not take it or cannot be asked", async () => {
  for (const takes of [
    vi.fn(async () => false),
    vi.fn(async () => {
      throw new Error("no such address");
    }),
  ]) {
    forgetStatePlaces();
    await tell([...STILL, [14000, 8000, 400], [15000, 8000, 400]], takes);
    expect(takes).toHaveBeenCalledTimes(1);
    expect(statePlaceOf("qwen4")).toBe("tail");
  }
});

it("goes back for good if it does not help or the server refuses it", async () => {
  await tell([...STILL, [14000, 8000, 400], [15000, 8000, 400]]);
  expect(statePlaceOf("qwen4")).toBe("tail");
  await tell([...STILL, ...STILL]);
  expect(statePlaceOf("qwen4")).toBe("tail");

  await tell(STILL, yes, "other");
  expect(statePlaceOf("other")).toBe("message");
  stateMessageRefused("other");
  await tell([...STILL, ...STILL], yes, "other");
  expect(statePlaceOf("other")).toBe("tail");
});

it("a request that was on its way when the state moved says nothing about the new place", async () => {
  await tell(STILL);
  await tell([[14000, 8000, 400]], yes, "qwen4", false);
  await tell([[15000, 8000, 400]]);
  expect(statePlaceOf("qwen4")).toBe("message");
  await tell([[16000, 14500, 400]]);
  expect(statePlaceOf("qwen4")).toBe("message");
});
