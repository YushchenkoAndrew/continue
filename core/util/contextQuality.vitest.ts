import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";

// @ts-ignore a script without types
import * as bench from "../../scripts/context-quality.mjs";

/**
 * The benchmark itself, on a made-up server whose "model" forgets everything but the last part of its
 * context. Says nothing about a real model.
 */
const seen: any[] = [];
let sees = 1;
const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const send = (x: unknown) => res.end(JSON.stringify(x));
    if (req.url!.startsWith("/props"))
      return send({ default_generation_settings: { n_ctx: 20_000 } });
    const body = JSON.parse(raw);
    if (req.url === "/tokenize")
      return send({ tokens: new Array(Math.ceil(body.content.length / 4)) });
    seen.push(body);
    const text = body.messages[1].content as string;
    const code = text.slice(Math.floor(text.length * (1 - sees)));
    const find = (r: RegExp) => r.exec(code)?.[1];
    const active = find(/activeProfile = "(\w+)"/);
    const answer = /EXPORT_BATCH/.test(text.slice(-200))
      ? find(/EXPORT_BATCH_SIZE = (\d+)/)
      : /logged out/.test(text.slice(-200))
        ? find(/idleCutoffSeconds: (\d+)/)
        : /wholesale/.test(text.slice(-200))
          ? find(/wholesaleOrderLimit\(\): number \{\s+return (\d+)/)
          : active && find(new RegExp(`${active}: \\{ port: (\\d+)`));
    send({
      choices: [
        {
          message: { content: `<think>maybe 99999</think>${answer ?? "1111"}` },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: Math.ceil(text.length / 4) },
    });
  });
});
let url = "";
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());
const run = (o = {}) =>
  bench.run(
    { url, positions: ["start", "middle", "end"], repeat: 1, ...o },
    () => {},
  );

it("a model that finds everything gets every question right", async () => {
  sees = 1;
  const rows = await run();
  // 25, 50 and 75 % of the context; at 90 % there is room for the answer as well
  expect(rows).toHaveLength(4 * 3 * 4);
  expect(rows.every((r: any) => r.right)).toBe(true);
  for (const r of rows)
    expect(Math.abs(r.promptTokens - r.size) / r.size).toBeLessThan(0.06);
});

it("one that sees the last half of it only fails where the evidence is before that", async () => {
  sees = 0.4;
  const rows = await run({ sizes: [10_000] });
  const right = (p: string) =>
    rows.filter((r: any) => r.position === p && r.right).length;
  expect([right("start"), right("middle"), right("end")]).toEqual([0, 0, 4]);
  expect(bench.summary(rows)).toMatch(/10000\s+0\/4\s+0\/4\s+4\/4/);
});

it("the four questions of a text share all of it, so a server reads it once", async () => {
  seen.length = 0;
  await run({ sizes: [8000], positions: ["middle"] });
  const texts = seen.map(
    (b) => b.messages[1].content.split("\n\nQuestion:")[0],
  );
  expect(new Set(texts).size).toBe(1);
  expect(seen[0].temperature).toBe(0);
});

it("an answer is judged by its last number, not by one that was thought of", () => {
  expect(bench.isRight("<think>1234</think> 5,678", "5678")).toBe(true);
  expect(bench.isRight("not 5678 but 1234", "5678")).toBe(false);
  expect(bench.isRight("<think>5678", "5678")).toBe(false);
  expect(bench.isRight(undefined, "5678")).toBe(false);
});
