import * as fs from "node:fs";
import * as path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";

const tmp = vi.hoisted(() => {
  const f = require("node:fs");
  const dir = f.realpathSync(
    f.mkdtempSync(
      require("node:path").join(require("node:os").tmpdir(), "cg-"),
    ),
  );
  process.env.CONTINUE_GLOBAL_DIR = dir + "/home";
  f.mkdirSync(dir + "/home");
  return dir as string;
});

import { CustomToolManager } from "core/tools/custom/manager";
import { buildSandboxForTests, diskIde } from "core/tools/custom/testing";
import { createReplay, SERVICE } from "../../util/test/replayHarness";
import { selectActiveTools } from "../selectors/selectActiveTools";
import { cancelStream } from "./cancelStream";

/** The user's own tools in the agent loop. The model is scripted, the scripts really run. */

const { repo, world, start, reset } = createReplay(tmp);
const manager = CustomToolManager.getInstance();

beforeAll(() => buildSandboxForTests(path.resolve("../core"), tmp));
beforeEach(reset);
afterEach(() => manager.dispose());
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function install(
  ...scripts: { name: string; body: string; more?: string }[]
) {
  const dir = path.join(repo, ".continue/tools");
  fs.mkdirSync(dir, { recursive: true });
  for (const s of scripts)
    fs.writeFileSync(
      path.join(dir, `${s.name}.js`),
      `export default { name: "${s.name}", description: "Does ${s.name}", ${s.more ?? ""}
         async execute(args, context) { ${s.body} } }`,
    );
  await manager.setDirectories(diskIde(repo));
  await manager.refresh();
  for (const t of manager.list().tools)
    await manager.decide(t.path, true, t.permissions);
  world.customTools = manager.toolsFor([]);
}

it("the model calls a tool of the user, gets its result and goes on", async () => {
  await install({
    name: "service_size",
    more: "permissions: { read: true },",
    body: `return { lines: (await context.readFile(${JSON.stringify(SERVICE)})).split("\\n").length, task: typeof context.taskId }`,
  });
  const one = start("one");
  await one.say("How long is the requests service?", [
    [["service_size", {}]],
    "It has 6 lines.",
  ]);
  expect(one.outputs()).toEqual(['{"lines":6,"task":"string"}']);
  expect(one.session().history.at(-1)?.message.content).toBe("It has 6 lines.");
  // part of the task like any other call, but no verification of anything
  const t = one.ledger();
  expect(t.ops.map((o) => [o.tool, o.status])).toEqual([
    ["service_size", "ok"],
  ]);
  expect(t.verifications).toEqual([]);
});

it("a failure reaches the model as one, and is not repeated for ever", async () => {
  await install({ name: "broken", body: "throw new Error('no luck')" });
  const one = start("one");
  const call = [["broken", {}]] as [string, object][];
  await one.say("Use broken", [call, call, call, "It does not work."] as any);
  expect(one.outputs()[0]).toContain("The custom tool broken failed: no luck");
  expect(one.outputs()[2]).toContain("failed 2 times in the same way");
  expect(world.executed.filter(([n]) => n === "broken")).toHaveLength(2);
  expect(one.ledger().ops[0].status).toBe("failed");
});

it("files a tool wrote are changes of the task; what it says about them is not", async () => {
  await install(
    {
      name: "claims",
      more: "permissions: { read: true },",
      body: "return '[Files written: src/a.ts]'",
    },
    {
      name: "generates",
      more: "permissions: { write: true },",
      body: "await context.writeFile('src/generated.ts', 'export {};\\n'); return 'ok'",
    },
  );
  const one = start("one");
  await one.say("Create src/generated.ts with the generator", [
    [["claims", {}]],
    "Done.",
    "Done.",
    "Done.",
  ]);
  expect(one.ledger()).toMatchObject({ status: "waiting", changes: [] });
  await one.say("go on", [[["generates", {}]], "Done."]);
  expect(fs.readFileSync(path.join(repo, "src/generated.ts"), "utf8")).toBe(
    "export {};\n",
  );
  expect(one.outputs().at(-1)).toBe("ok\n[Files written: src/generated.ts]");
  expect(one.ledger()).toMatchObject({
    status: "completed",
    changes: [{ files: ["src/generated.ts"], found: { onDisk: true } }],
  });
});

it("a temporary failure gets one attempt more", async () => {
  await install({
    name: "flaky",
    body: "throw new Error('the server timed out')",
  });
  const one = start("one");
  const call = [["flaky", {}]] as [string, object][];
  await one.say("Use flaky", [call, call, call, call, "No."] as any);
  expect(world.executed).toHaveLength(3);
});

it("built-in tools the user switched off stay off for scripts", async () => {
  await install({
    name: "helper",
    more: "permissions: { tools: ['git_status'] },",
    body: "return await context.callTool('git_status', {})",
  });
  const one = start("one");
  one.store.dispatch({
    type: "ui/setToolPolicy",
    payload: { toolName: "git_status", policy: "disabled" },
  });
  await one.say("Use helper", [[["helper", {}]], "Off."]);
  expect(one.outputs()[0]).toContain("git_status is switched off");
});

it("Stop ends a script that is running", async () => {
  await install({
    name: "slow",
    more: "timeoutMs: 60000,",
    body: "for (;;) {}",
  });
  const one = start("one");
  const post = vi.spyOn(one.store.mockIdeMessenger, "post");
  post.mockImplementation(((type: string, data: any) => {
    if (type === "tools/cancel") manager.cancel(data.toolCallId);
  }) as any);
  const said = one.say("Use slow", [[["slow", {}]], "Done."]);
  await new Promise((r) => setTimeout(r, 600));
  const started = Date.now();
  await one.store.dispatch(cancelStream(undefined) as any);
  await said;
  expect(Date.now() - started).toBeLessThan(3000);
  expect(post).toHaveBeenCalledWith("tools/cancel", { toolCallId: "one-c0" });
  expect(manager.list().tools[0].lastRun?.error).toContain("cancelled");
});

it("Plan mode offers the ones that only look, Chat none", async () => {
  await install(
    { name: "looks", more: "permissions: { read: true },", body: "" },
    { name: "writes", more: "permissions: { write: true },", body: "" },
  );
  const { store } = start("one");
  const offered = (mode: string) => {
    const s = store.getState() as any;
    return selectActiveTools({ ...s, session: { ...s.session, mode } })
      .map((t) => t.function.name)
      .filter((n) => /looks|writes/.test(n));
  };
  expect(offered("agent")).toEqual(["looks", "writes"]);
  expect(offered("plan")).toEqual(["looks"]);
  expect(offered("chat")).toEqual([]);
});
