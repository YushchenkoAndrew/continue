/** What the sandbox worker and the extension say to each other. */

export interface SandboxJob {
  kind: "describe" | "run";
  source: string;
  /** File name for error messages. */
  file: string;
  args?: Record<string, unknown>;
  /** Plain values of the context object. */
  info?: Record<string, unknown>;
  timeoutMs: number;
  maxResultChars: number;
}

/** What a script exports, as far as it is data. Not checked yet. */
export interface RawDefinition {
  name?: unknown;
  description?: unknown;
  parameters?: unknown;
  permissions?: unknown;
  timeoutMs?: unknown;
  apiVersion?: unknown;
  version?: unknown;
  metadata?: unknown;
  hasExecute: boolean;
  unknownKeys: string[];
}

export interface SandboxResult {
  /** nothing, text as it is, or JSON */
  kind: "none" | "text" | "json";
  text: string;
  /** Length before it was cut. */
  total: number;
}

export type FromWorker =
  /** QuickJS is up; the time limit counts from here */
  | { type: "ready" }
  | { type: "host"; id: number; method: string; args: unknown[] }
  | { type: "log"; text: string }
  | { type: "described"; definition: RawDefinition }
  | { type: "done"; result: SandboxResult }
  | { type: "failed"; message: string };

export type ToWorker =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; error: string };
