import * as http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { Tool } from "..";

const connection = vi.hoisted(() => ({ client: undefined as any }));
vi.mock("../context/mcp/MCPManagerSingleton", () => ({
  MCPManagerSingleton: {
    getInstance: () => ({
      getConnection: () => ({
        client: connection.client,
        options: { timeout: timeoutMs },
      }),
    }),
  },
}));

import { takeFacts } from "./callFacts";
import { callTool, cancelRemoteCall, encodeMCPToolUri } from "./callTool";

/** A real MCP server and client, connected in memory. */
let cancelled = 0;
let timeoutMs = 60_000;
const answers: Record<string, any> = {
  text: {
    content: [
      { type: "text", text: "a" },
      { type: "text", text: "b" },
    ],
  },
  empty: { content: [] },
  structured: { content: [], structuredContent: { n: 1 } },
  blob: {
    content: [
      { type: "resource", resource: { uri: "file:///x.png", blob: "AAAA" } },
      { type: "image", data: "AAAA", mimeType: "image/png" },
      { type: "text", text: "after" },
    ],
  },
  link: {
    content: [{ type: "resource_link", uri: "file:///a.md", name: "A" }],
  },
  failed: { isError: true, content: [{ type: "text", text: "no such issue" }] },
};
beforeAll(async () => {
  const server = new Server(
    { name: "s", version: "1" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(CallToolRequestSchema, async (r, { signal }) => {
    if (r.params.name !== "slow") return answers[r.params.name];
    await new Promise<void>((done) =>
      signal.addEventListener("abort", () => (cancelled++, done())),
    );
    return answers.text;
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  connection.client = new Client({ name: "c", version: "1" });
  await Promise.all([server.connect(a), connection.client.connect(b)]);
});
afterAll(() => connection.client.close());

const call = (name: string, uri = encodeMCPToolUri("s", name)) => {
  const tool = {
    type: "function",
    displayTitle: name,
    uri,
    function: { name, parameters: { type: "object", properties: {} } },
  } as unknown as Tool;
  return callTool(
    tool,
    { id: "c", type: "function", function: { name, arguments: "{}" } },
    { tool, toolCallId: "c", fetch: (u: any, i: any) => fetch(u, i) } as any,
  );
};
const text = async (name: string) =>
  (await call(name)).contextItems.map((i) => i.content);

it("everything a server sends arrives, or is named", async () => {
  expect(await text("text")).toEqual(["a", "b"]);
  expect(await text("empty")).toEqual([
    "The tool finished and returned nothing.",
  ]);
  expect(await text("structured")).toEqual(['{"n":1}']);
  expect(await text("link")).toEqual(["A: file:///a.md"]);
  const blob = await text("blob");
  expect(blob).toHaveLength(3);
  expect(blob[0]).toContain("file that is not text (file:///x.png)");
  expect(blob[1]).toContain('"image"');
  expect(blob[2]).toBe("after");
});

it("a failure is an error, in the words of the server", async () => {
  const r = await call("failed");
  expect(r.errorMessage).toBe("no such issue");
  expect(r.contextItems).toEqual([]);
});

it("a server that does not answer in time says so, and that it may have done it", async () => {
  timeoutMs = 100;
  const r = await call("slow");
  timeoutMs = 60_000;
  expect(r.errorReason).toBe("timed_out");
  expect(r.errorMessage).toMatch(/not answered in time.*may have carried/);
  expect(takeFacts("c")).toMatchObject({ timedOut: true });
  cancelled = 0;
});

it("Stop reaches the server, and the call ends at once as cancelled", async () => {
  const running = call("slow");
  await new Promise((r) => setTimeout(r, 50));
  expect(cancelRemoteCall("c")).toBe(true);
  expect((await running).errorMessage).toMatch(/^Cancelled by the user/);
  await new Promise((r) => setTimeout(r, 50));
  expect(cancelled).toBe(1);
  expect(cancelRemoteCall("c")).toBe(false);
});

it("a tool behind an address: its answer, no answer, a wrong answer", async () => {
  const server = http.createServer((q, r) => {
    if (q.url === "/hang") return;
    r.writeHead(q.url === "/500" ? 500 : 200);
    r.end(
      q.url === "/ok"
        ? '{"output":[{"name":"n","description":"d","content":"fine"}]}'
        : "<html>",
    );
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const at = (p: string) =>
    call("h", `http://127.0.0.1:${(server.address() as any).port}${p}`);
  expect((await at("/ok")).contextItems[0].content).toBe("fine");
  expect((await at("/html")).errorMessage).toContain("not with");
  expect((await at("/500")).errorMessage).toContain("(500)");
  const hanging = at("/hang");
  await new Promise((r) => setTimeout(r, 100));
  cancelRemoteCall("c");
  expect((await hanging).errorMessage).toMatch(/^Cancelled/);
  (server as any).closeAllConnections(); // newer than the types of the extension
  server.close();
});
