import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

/** The model check of the live tests, against servers that list their models in different ways. */
let listed: unknown;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-"));
const server = http.createServer((_, r) => {
  r.writeHead(listed ? 200 : 404, { "Content-Type": "application/json" });
  r.end(JSON.stringify(listed ?? {}));
});
beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  fs.writeFileSync(
    path.join(dir, "config.yaml"),
    `models:
  - name: Qwen4 35B A3B
    provider: openai
    model: qwen4:35b-a3b
    apiBase: http://127.0.0.1:${(server.address() as AddressInfo).port}/v1
    roles: [chat, edit, apply]
  - name: Qwen4 35B A3B Think
    provider: openai
    model: qwen4:35b-a3b
    apiBase: http://127.0.0.1:${(server.address() as AddressInfo).port}/v1
    roles: [chat]
`,
  );
  vi.stubEnv("LIVE_CONFIG", path.join(dir, "config.yaml"));
});
afterAll(() => {
  server.close();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});
const label = async (wanted?: string) => {
  vi.resetModules();
  vi.stubEnv("LIVE_MODEL", wanted ?? "");
  return (await (await import("./liveModel")).liveModel()).label;
};
const ids = (...list: object[]) => (listed = { data: list });

it("knows the model under the name of its preset, by alias, or by its own", async () => {
  ids({ id: "qwen3.5-9b" }, { id: "qwen4-35b-a3b" });
  expect(await label("qwen4:35b-a3b")).toContain(
    "Qwen4 35B A3B (qwen4:35b-a3b, listed by the server as qwen4-35b-a3b)",
  );
  ids({ id: "main", aliases: ["qwen4:35b-a3b"] });
  expect(await label()).toContain("listed by the server as main");
  ids({ id: "qwen4:35b-a3b" });
  expect(await label()).toContain("offered by the server");
});

it("says which entry of several it took", async () => {
  ids({ id: "qwen4-35b-a3b" });
  expect(await label()).toMatch(/^Qwen4 35B A3B Think \(/);
  expect(await label("qwen4:35b-a3b")).toContain(
    "LIVE_MODEL also fits Qwen4 35B A3B Think",
  );
  expect(await label("35B A3B Think")).not.toContain("also fits");
});

it("still refuses to run when the server has only other models", async () => {
  ids({ id: "qwen3.5-9b" }, { id: "qwen4-35b" });
  await expect(label()).rejects.toThrow(
    "does not offer qwen4:35b-a3b. It has: qwen3.5-9b, qwen4-35b",
  );
  listed = undefined;
  expect(await label()).toContain("the server lists no models");
});
