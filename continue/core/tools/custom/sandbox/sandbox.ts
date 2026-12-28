import * as fs from "node:fs";
import * as path from "node:path";
import { Worker } from "node:worker_threads";

import type {
  FromWorker,
  RawDefinition,
  SandboxJob,
  SandboxResult,
  ToWorker,
} from "./protocol";

/** Name of the built worker, next to the extension's own bundle. */
export const SANDBOX_FILE = "customToolSandbox.js";

const DESCRIBE_TIMEOUT_MS = 3000;
/** The most it may take to start the thread and compile QuickJS; not charged to the script. */
const START_MS = 10_000;
const MAX_LOGS = 100;
const MAX_LOG_CHARS = 500;
export const MAX_ERROR_CHARS = 1500;

let workerPath: string | undefined;
export function setSandboxPath(file: string | undefined) {
  workerPath = file;
}

export type HostCall = (
  method: string,
  args: unknown[],
  signal: AbortSignal,
) => Promise<unknown>;

export class ToolTimeout extends Error {}
export class ToolCancelled extends Error {}

interface Started<T> {
  result: T;
  logs: string[];
}

/** The logs of a run that failed, for the diagnostics. */
export const logsOf = (e: unknown): string[] =>
  (e as { logs?: string[] })?.logs ?? [];

function start<T>(
  job: SandboxJob,
  pick: (m: FromWorker) => T | undefined,
  host?: HostCall,
  signal?: AbortSignal,
): Promise<Started<T>> {
  const { timeoutMs } = job;
  const file = workerPath ?? path.join(__dirname, SANDBOX_FILE);
  if (!fs.existsSync(file))
    return Promise.reject(
      new Error(
        `The sandbox for custom tools is missing (${file}). Rebuild the extension.`,
      ),
    );
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ToolCancelled("cancelled"));
    const logs: string[] = [];
    const calls = new AbortController();
    const worker = new Worker(file, {
      workerData: job,
      // nothing of ours is in there, not even by way of the environment
      env: {},
      execArgv: [],
      stdout: true,
      stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: 192 },
    });
    let over = false;
    const end = (act: () => void) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      calls.abort(); // programs and requests the script started end with it
      void worker.terminate();
      act();
    };
    const fail = (e: Error) => end(() => reject(Object.assign(e, { logs })));
    const late = () =>
      fail(
        new ToolTimeout(
          `stopped after ${timeoutMs / 1000} s, its time limit (timeoutMs in its definition)`,
        ),
      );
    let timer = setTimeout(
      () => fail(new Error("the sandbox did not start")),
      START_MS,
    );
    const onAbort = () => fail(new ToolCancelled("cancelled by the user"));
    signal?.addEventListener("abort", onAbort, { once: true });

    worker.on("message", (m: FromWorker) => {
      if (over) return;
      if (m.type === "ready") {
        clearTimeout(timer);
        timer = setTimeout(late, timeoutMs);
        return;
      }
      if (m.type === "log") {
        if (logs.length < MAX_LOGS) logs.push(m.text.slice(0, MAX_LOG_CHARS));
        else if (logs.length === MAX_LOGS) logs.push("… more was logged");
        return;
      }
      if (m.type === "failed") {
        if (/^InternalError: interrupted/.test(m.message)) late();
        else fail(new Error(m.message.slice(0, MAX_ERROR_CHARS)));
        return;
      }
      if (m.type === "host") {
        const answer = (r: ToWorker) => {
          if (!over) worker.postMessage(r);
        };
        const call = host
          ? host(m.method, m.args, calls.signal)
          : Promise.reject(
              new Error(
                `context.${m.method} can only be used inside execute()`,
              ),
            );
        call.then(
          (value) => answer({ id: m.id, ok: true, value }),
          (e) =>
            answer({
              id: m.id,
              ok: false,
              error: (e instanceof Error ? e.message : String(e)).slice(
                0,
                MAX_ERROR_CHARS,
              ),
            }),
        );
        return;
      }
      const result = pick(m);
      if (result !== undefined) end(() => resolve({ result, logs }));
    });
    worker.on("error", (e: Error) =>
      fail(
        new Error(
          (e as NodeJS.ErrnoException).code === "ERR_WORKER_OUT_OF_MEMORY"
            ? "it used too much memory"
            : `the sandbox failed: ${e.message}`,
        ),
      ),
    );
    worker.on("exit", () =>
      fail(new Error("the sandbox ended without a result")),
    );
  });
}

/** Loads a script without giving it anything, to see what it defines. */
export async function describeScript(
  source: string,
  file: string,
): Promise<RawDefinition> {
  const { result } = await start(
    {
      kind: "describe",
      source,
      file,
      timeoutMs: DESCRIBE_TIMEOUT_MS,
      maxResultChars: 0,
    },
    (m) => (m.type === "described" ? m.definition : undefined),
  );
  return result;
}

export function runScript(params: {
  source: string;
  file: string;
  args: Record<string, unknown>;
  info: Record<string, unknown>;
  timeoutMs: number;
  maxResultChars: number;
  host: HostCall;
  signal?: AbortSignal;
}): Promise<Started<SandboxResult>> {
  const { host, signal, ...job } = params;
  return start(
    { kind: "run", ...job },
    (m) => (m.type === "done" ? m.result : undefined),
    host,
    signal,
  );
}
