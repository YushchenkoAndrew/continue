/**
 * Runs one script, once, in a worker thread of its own: QuickJS compiled to WebAssembly. The script
 * sees the language and the context object, nothing of Node. The worker is ended by the extension
 * when it is done, takes too long or is cancelled, whatever the script is doing at that moment.
 *
 * Built into a file of its own (see scripts/buildToolSandbox.cjs) and started from sandbox.ts.
 */
import { parentPort, workerData } from "node:worker_threads";

import variant from "@jitl/quickjs-singlefile-cjs-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  QuickJSContext,
  QuickJSDeferredPromise,
  QuickJSHandle,
} from "quickjs-emscripten-core";

import { PRELUDE } from "./prelude";
import type { FromWorker, SandboxJob, ToWorker } from "./protocol";

const MEMORY = 64 * 1024 * 1024;
const STACK = 512 * 1024;
const MAX_WAITING = 200;

const send = (message: FromWorker) => parentPort!.postMessage(message);

/** `TypeError: x is not a function (count.js:12)` */
function errorText(ctx: QuickJSContext, handle: QuickJSHandle): string {
  const e = ctx.dump(handle);
  if (e === null || typeof e !== "object") return String(e);
  const text = `${e.name && e.name !== "Error" ? `${e.name}: ` : ""}${e.message ?? JSON.stringify(e)}`;
  const line = [
    ...String(e.stack ?? "").matchAll(/([\w.-]+\.m?js):(\d+)/g),
  ].find((m) => m[1] !== "prelude.js");
  return line ? `${text} (${line[1]}:${line[2]})` : text;
}

async function main(job: SandboxJob) {
  const quickjs = await newQuickJSWASMModuleFromVariant(
    // the package is CommonJS; bundlers differ in where they put its default export
    ((variant as any).default ?? variant) as any,
  );
  const runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(MEMORY);
  runtime.setMaxStackSize(STACK);
  const deadline = Date.now() + job.timeoutMs;
  runtime.setInterruptHandler(() => Date.now() > deadline);
  send({ type: "ready" });
  runtime.setModuleLoader(() => {
    throw new Error(
      "import is not available: a custom tool is one file without dependencies",
    );
  });
  const ctx = runtime.newContext();

  const waiting = new Map<number, QuickJSDeferredPromise>();
  let nextId = 0;
  let wake = () => {};

  const host = ctx.newFunction("host", (methodH, argsH) => {
    const method = ctx.getString(methodH);
    const args = JSON.parse(ctx.getString(argsH));
    if (method === "log") {
      send({ type: "log", text: String(args[0]) });
      return ctx.undefined;
    }
    const deferred = ctx.newPromise();
    if (waiting.size >= MAX_WAITING) {
      const error = ctx.newError(
        `more than ${MAX_WAITING} calls at the same time; await them in groups`,
      );
      deferred.reject(error);
      error.dispose();
      return deferred.handle;
    }
    const id = nextId++;
    waiting.set(id, deferred);
    send({ type: "host", id, method, args });
    return deferred.handle;
  });

  parentPort!.on("message", (m: ToWorker) => {
    const deferred = waiting.get(m.id);
    if (!deferred) return;
    waiting.delete(m.id);
    if (m.ok) {
      const value =
        m.value === undefined
          ? ctx.undefined
          : ctx.newString(JSON.stringify(m.value));
      deferred.resolve(value);
    } else {
      deferred.reject(ctx.newError(m.error));
    }
    wake();
  });

  /** Runs what is ready and waits for the extension's answers until the promise is settled. */
  async function settle(promise: QuickJSHandle): Promise<QuickJSHandle> {
    for (;;) {
      const jobs = runtime.executePendingJobs();
      if (jobs.error) throw new Error(errorText(ctx, jobs.error));
      const state = ctx.getPromiseState(promise);
      if (state.type === "fulfilled") return state.value;
      if (state.type === "rejected")
        throw new Error(errorText(ctx, state.error));
      if (waiting.size === 0)
        throw new Error(
          "the script waits for a promise that nothing will ever settle",
        );
      await new Promise<void>((resolve) => (wake = resolve));
    }
  }
  const unwrap = (r: ReturnType<QuickJSContext["evalCode"]>) => {
    if (r.error) throw new Error(errorText(ctx, r.error));
    return r.value;
  };

  const prelude = unwrap(ctx.evalCode(PRELUDE, "prelude.js"));
  const own = (name: string) => ctx.getProp(prelude, name);
  unwrap(ctx.callFunction(own("console"), ctx.undefined, host));

  let exports = unwrap(ctx.evalCode(job.source, job.file, { type: "module" }));
  if (ctx.getPromiseState(exports).type !== "fulfilled" || isPromise(exports))
    exports = await settle(exports); // await at the top level of the script
  const definition = ctx.getProp(exports, "default");

  if (job.kind === "describe") {
    const text = ctx.getString(
      unwrap(ctx.callFunction(own("describe"), ctx.undefined, definition)),
    );
    send({ type: "described", definition: JSON.parse(text) });
    return;
  }
  const result = await settle(
    unwrap(
      ctx.callFunction(own("run"), ctx.undefined, [
        definition,
        ctx.newString(JSON.stringify(job.args ?? {})),
        ctx.newString(JSON.stringify(job.info ?? {})),
        host,
        ctx.newNumber(job.maxResultChars),
      ]),
    ),
  );
  send({ type: "done", result: JSON.parse(ctx.getString(result)) });

  function isPromise(h: QuickJSHandle): boolean {
    const state = ctx.getPromiseState(h);
    return !(state.type === "fulfilled" && state.notAPromise);
  }
}

main(workerData as SandboxJob).catch((e) =>
  send({ type: "failed", message: e instanceof Error ? e.message : String(e) }),
);
