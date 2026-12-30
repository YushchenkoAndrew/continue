/**
 * Tools the user writes: one JavaScript file each. Types shared by core and the chat UI, so no Node
 * imports here. How it fits together is described in README.md next to this file.
 */

export const CUSTOM_TOOL_GROUP = "Custom Tools";
export const CUSTOM_TOOL_API_VERSION = 1;
/** Name of the result item that lists the files a run changed, one per line in its description. */
export const FILES_WRITTEN = "Files written";

/**
 * One thing a script may do, as text: `read`, `write`, `network:<host>`, `run:<program>`,
 * `env:<NAME>`, `tool:<built-in tool>`. Lists of these are what is asked for, approved and compared.
 */
export type Permission = string;

export type CustomToolSource = "user" | "workspace";

export type CustomToolStatus =
  /** offered to the model */
  | "ready"
  /** new, or asks for more than was approved */
  | "needs-approval"
  | "rejected"
  | "disabled"
  /** its name belongs to another tool */
  | "conflict"
  /** the file does not define a usable tool */
  | "invalid";

export interface CustomToolRun {
  at: number;
  durationMs: number;
  ok: boolean;
  error?: string;
  /** What the script logged; kept in memory only. */
  logs: string[];
}

export interface CustomToolInfo {
  /** Absolute path of the script; identifies the tool. */
  path: string;
  uri: string;
  source: CustomToolSource;
  language: "JavaScript";
  status: CustomToolStatus;
  /** What is wrong (invalid, conflict), in words for the user. */
  problem?: string;
  /** File name until the script was understood. */
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
  permissions: Permission[];
  /** The permissions that still have to be approved. */
  newPermissions: Permission[];
  timeoutMs: number;
  /** Of the code as it is now; an approval is for this. */
  hash: string;
  version?: string;
  /** Other code than the approved one does not run. Not so for the user's own scripts. */
  pinned: boolean;
  /** The code is not the one that was approved. */
  changedSinceApproval: boolean;
  metadata?: Record<string, unknown>;
  runs: number;
  failures: number;
  lastRun?: CustomToolRun;
}

export interface CustomToolList {
  tools: CustomToolInfo[];
  /** Where tools are looked for, in order of precedence. */
  directories: { path: string; source: CustomToolSource; exists: boolean }[];
}
