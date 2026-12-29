import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it } from "vitest";
import { forgetTemplates, takesNoteAfterResults } from "./noteTemplate";

let server: http.Server;
let asked: { url?: string; body: any; auth?: string }[] = [];
let answer: (messages: any[]) => [status: number, body: unknown];

beforeEach(async () => {
  forgetTemplates();
  asked = [];
  server = http.createServer((q, r) => {
    let raw = "";
    q.on("data", (d) => (raw += d));
    q.on("end", () => {
      const body = JSON.parse(raw);
      asked.push({ url: q.url, body, auth: q.headers.authorization });
      const [status, out] = answer(body.messages);
      r.writeHead(status, { "Content-Type": "application/json" });
      r.end(JSON.stringify(out));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
});
afterEach(() => server.close());

const llm = (more = {}) => ({
  apiBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`,
  model: "qwen4:35b-a3b",
  ...more,
});
const written = (messages: any[]) =>
  messages
    .map(
      (m) => `<|im_start|>${m.role}\n${m.reasoning_content ?? ""}${m.content}`,
    )
    .join("<|im_end|>\n");

it("a template that keeps everything in its order takes it; asked once, without generating", async () => {
  answer = (m) => [200, { prompt: written(m) }];
  expect(await takesNoteAfterResults(llm({ apiKey: "k" }), true)).toBe(true);
  expect(await takesNoteAfterResults(llm({ apiKey: "k" }), true)).toBe(true);
  expect(asked).toHaveLength(1);
  expect(asked[0]).toMatchObject({
    url: "/apply-template",
    auth: "Bearer k",
    body: { model: "qwen4:35b-a3b" },
  });
});

it("one that drops the reasoning of earlier steps does not, unless there is none", async () => {
  answer = (m) => [
    200,
    {
      prompt: written(m.map((x) => ({ ...x, reasoning_content: undefined }))),
    },
  ];
  expect(await takesNoteAfterResults(llm(), true)).toBe(false);
  expect(await takesNoteAfterResults(llm(), false)).toBe(true);
});

it("one that refuses the order, or a server that knows no such address, does not", async () => {
  answer = () => [500, { error: "roles must alternate" }];
  expect(await takesNoteAfterResults(llm(), false)).toBe(false);
  expect(await takesNoteAfterResults(llm(), false)).toBe(false);
  expect(asked).toHaveLength(1);
});

it("a server that is still loading is asked again; one elsewhere never", async () => {
  answer = () => [503, {}];
  expect(await takesNoteAfterResults(llm(), false)).toBe(false);
  answer = (m) => [200, { prompt: written(m) }];
  expect(await takesNoteAfterResults(llm(), false)).toBe(true);
  expect(
    await takesNoteAfterResults(
      { apiBase: "https://api.example.com/v1", model: "x" },
      false,
    ),
  ).toBe(false);
});
