/**
 * What the agent can be given on top of its built-in tools. Shared by core and the chat, so no Node
 * imports here. How it fits together: README.md next to this file.
 *
 * - A skill is text: how something is done here. It never runs anything.
 * - A tool is a script with a schema and permissions (core/tools/custom runs it).
 * - A workflow is a list of steps, each an ordinary tool call or a piece of work for the model.
 */
import type { FileChange } from "../tools/approval/plan";

export const KINDS = ["skill", "tool", "workflow"] as const;
export type Kind = (typeof KINDS)[number];
/** Where it lives: `.continue` of the workspace, or `~/.continue` for all of them. */
export type Scope = "workspace" | "user";

export type CapabilityStatus =
  | "ready"
  /** New, asks for more, or is not the text or code that was approved. */
  | "needs-approval"
  | "rejected"
  | "disabled"
  /** Another one of this name comes first. */
  | "conflict"
  | "invalid";

export type ChangeAction =
  "install" | "enable" | "disable" | "revert" | "remove";

/** One thing that was looked at before the user is asked. */
export interface Check {
  name: string;
  ok: boolean;
  /** What is wrong, or worth knowing though it is fine. */
  detail?: string;
}

/** Files of a capability by their path in its folder, `/` between the parts. */
export type Files = Record<string, string>;

export interface VersionEntry {
  version: string;
  hash: string;
  at: number;
  action: "install" | "update" | "revert";
}

export interface CapabilityInfo {
  kind: Kind;
  name: string;
  scope: Scope;
  status: CapabilityStatus;
  problem?: string;
  description: string;
  version: string;
  hash: string;
  /** Main file, and all files by their path next to it. */
  path: string;
  uri: string;
  files: string[];
  /** Installed through a draft: there is a history to go back to. */
  history: VersionEntry[];
  installedAt?: number;
  lastUsedAt?: number;
  /** Tools: what it may do, in words. Workflows: the tools it uses. */
  needs: string[];
  /** Tools and workflows: the arguments. */
  parameters?: Record<string, unknown>;
}

export interface DraftInfo {
  kind: Kind;
  name: string;
  description: string;
  version: string;
  hash: string;
  files: string[];
  /** Folder on the disk, outside of every workspace. */
  path: string;
  state: "validation_failed" | "awaiting_approval" | "rejected";
  checks: Check[];
  /** Version of the installed one this would replace. */
  replaces?: string;
  updatedAt: number;
}

export interface CapabilityList {
  capabilities: CapabilityInfo[];
  drafts: DraftInfo[];
}

/** What the user sees before anything is installed or changed. */
export interface CapabilityFacts {
  readonly action: ChangeAction | "run";
  readonly what: Kind;
  readonly name: string;
  readonly description: string;
  readonly version: string;
  /** Installed now, when this is an update. */
  readonly from?: string;
  /** Where it goes, relative to the workspace or with `~`. */
  readonly place: string;
  readonly files: readonly FileChange[];
  /** For a tool: everything it may do; `isNew` is not granted yet. */
  readonly permissions?: readonly {
    readonly text: string;
    readonly isNew: boolean;
  }[];
  readonly checks: readonly Check[];
  /** Overlaps with what is there, and the like. */
  readonly notes: readonly string[];
  /** For a workflow: its steps in words. */
  readonly steps?: readonly string[];
  readonly parameters?: string;
}

// ------------------------------------------------------------------ workflows

export interface WorkflowStep {
  id: string;
  /** An ordinary tool call … */
  tool?: string;
  args?: Record<string, unknown>;
  /** … or work for the model, in words … */
  do?: string;
  /** … or a question to the user, who says whether it goes on. */
  ask?: string;
  /** Steps that have to be over first. */
  needs: string[];
  /** Only if an earlier step ended like this; otherwise it is left out. */
  when?: { step: string; is?: "ok" | "failed"; contains?: string };
  /** What its result has to be, or it counts as failed. */
  expect?: { contains?: string[]; tests?: "passed" };
  /** The workflow goes on without it. */
  optional?: boolean;
}

export interface Workflow {
  name: string;
  description: string;
  version: string;
  inputs: Record<
    string,
    { description?: string; required?: boolean; default?: string }
  >;
  steps: WorkflowStep[];
}

/** A run, kept in the result of the call that started it: later changes of the file do not reach it. */
export interface WorkflowRun {
  id: string;
  workflow: Workflow;
  hash: string;
  inputs: Record<string, string>;
  /** Tools that only look; only these run next to each other. */
  readOnly: string[];
}
