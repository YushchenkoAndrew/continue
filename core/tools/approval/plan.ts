import type { ApprovedChange } from "../../capabilities/manager";
import type { CapabilityFacts } from "../../capabilities/types";
import type { FoundConfig } from "../../database/config/types";
import type { TestRunner } from "../verification/testResult";

/**
 * What an approval is about: the one description of an action that the user sees and that is run.
 *
 * It is made once, in core, from what will be started (registry.ts). The chat shows it, the
 * approval names it by its id and fingerprint, and core runs the copy it kept. Nothing between the
 * two builds the action again. Pure data, so it can be sent to the chat and compared.
 *
 * Edits of files are not in here: they are reviewed in the editor, where the proposal is bound to
 * the version of the file. The card for them is made from what was sent there (FileChange).
 */
export type ExecutionPlan = Base &
  (
    | TestPlan
    | CheckPlan
    | CommandPlan
    | GitPlan
    | InstallPlan
    | CreatePlan
    | LogPlan
    | CapabilityPlan
    | WorkflowPlan
    | WorkflowResumePlan
    | DatabasePlan
    | ConnectionPlan
    | RequestPlan
    | ExportPlan
  );

interface Base {
  /** Of this preview. An approval counts for this id only, and once. */
  readonly id: string;
  /** Of what is run and what is shown for it. */
  readonly fingerprint: string;
  readonly tool: string;
  readonly toolCallId?: string;
  /** What is done, e.g. "Run tests". */
  readonly title: string;
  /** Text of the button that says yes, e.g. "Approve & Run". */
  readonly approve: string;
}

interface TestPlan {
  readonly kind: "tests";
  readonly run: Argv;
  readonly shown: ShownCommand & {
    readonly runner: string;
    readonly scope: string;
    /** What of the request is in the command. */
    readonly targets?: readonly string[];
    readonly filter?: string;
    readonly project?: string;
    readonly config?: string;
  };
}
/** Type check, linter, build. */
interface CheckPlan {
  readonly kind: "checks";
  readonly run: Argv;
  readonly shown: ShownCommand & { readonly targets?: readonly string[] };
}
interface CommandPlan {
  readonly kind: "shell";
  readonly run: Shell;
  readonly shown: ShownCommand;
}
/** A command of Git commands only, at least one of which changes something. */
interface GitPlan {
  readonly kind: "git";
  readonly run: Shell;
  readonly shown: ShownCommand & { readonly git: GitFacts };
}
/** A command that is one installation. */
interface InstallPlan {
  readonly kind: "install";
  readonly run: Shell;
  readonly shown: ShownCommand & { readonly install: InstallFacts };
}
interface CreatePlan {
  readonly kind: "create";
  /** The text itself stays in the call; its hash makes sure that it is that one. */
  readonly run: {
    readonly by: "create";
    readonly uri: string;
    readonly sha: string;
  };
  readonly shown: ShownFacts & {
    readonly path: string;
    readonly lines: number;
  };
}
/** Installs, changes or removes a skill, a tool or a workflow (core/capabilities). */
interface CapabilityPlan {
  readonly kind: "capability";
  readonly run: { readonly by: "capability" } & ApprovedChange;
  readonly shown: ShownFacts & { readonly capability: CapabilityFacts };
}
/** Starts a workflow. Its steps are calls of their own, each with its own approval. */
interface WorkflowPlan {
  readonly kind: "workflow";
  readonly run: {
    readonly by: "workflow";
    readonly name: string;
    readonly hash: string;
    readonly inputs: Readonly<Record<string, string>>;
  };
  readonly shown: ShownFacts & { readonly capability: CapabilityFacts };
}
/** Goes on with one that was approved at its start, as it was then. */
interface WorkflowResumePlan {
  readonly kind: "workflow";
  readonly run: { readonly by: "none" };
  readonly shown: ShownFacts;
}
/** Reads what an earlier run has printed; nothing is started. */
interface LogPlan {
  readonly kind: "log";
  readonly run: { readonly by: "none" };
  readonly shown: ShownFacts;
}

/** Statements for a database, all in one transaction (tools/implementations/database.ts). */
interface DatabasePlan {
  readonly kind: "database";
  readonly run: {
    readonly by: "database";
    /** Id of the profile, and what the server says it is: both have to be the same when it runs. */
    readonly connection: string;
    readonly server: string;
    readonly address: string;
    readonly steps: readonly {
      readonly sql: string;
      readonly values: readonly unknown[];
      /** More rows than were shown are not changed: then all is taken back. */
      readonly most?: number;
    }[];
  };
  readonly shown: ShownFacts & { readonly database: DatabaseFacts };
}
export interface DatabaseFacts {
  readonly connection: string;
  /** PostgreSQL 16, database shop, user app */
  readonly server: string;
  /** db.example.com:5432, or the file */
  readonly address: string;
  readonly statements: readonly {
    readonly sql: string;
    readonly values: readonly string[];
    /** Update public.orders */
    readonly what: string;
    readonly rows?: { readonly n: number; readonly exact: boolean };
    readonly warnings: readonly string[];
  }[];
}
/** Connects to a database with what a configuration of the project says (core/database/config). */
interface ConnectionPlan {
  readonly kind: "connection";
  readonly run: {
    readonly by: "connection";
    readonly config: string;
    /** Stands for all its values, the password too, without saying anything about them. */
    readonly token: string;
    readonly name: string;
    /** Id of the connection that gets the new values. */
    readonly replaces?: string;
  };
  readonly shown: ShownFacts & {
    readonly connection: Readonly<FoundConfig> & {
      /** What the connection is called. */
      readonly as: string;
      readonly update?: true;
      readonly warnings: readonly string[];
    };
  };
}
/** One HTTP request (tools/implementations/apiTools.ts). */
interface RequestPlan {
  readonly kind: "request";
  readonly run: {
    readonly by: "request";
    readonly method: string;
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: string;
  };
  readonly shown: ShownFacts & {
    readonly request: {
      readonly method: string;
      readonly url: string;
      readonly headers: readonly {
        readonly name: string;
        readonly value: string;
      }[];
      readonly body?: string;
      /** To this computer. */
      readonly local: boolean;
    };
  };
}
/** Writes a dataset or a report to a file. */
interface ExportPlan {
  readonly kind: "export";
  readonly run: {
    readonly by: "export";
    readonly file: string;
    readonly source: string;
    readonly format: string;
    /** Of the dataset: it can be filled again under the same name. */
    readonly version: number;
    /** A file is replaced: as it was when the user was asked. */
    readonly replaces?: string;
  };
  readonly shown: ShownFacts & {
    readonly path: string;
    readonly what: string;
    readonly replaces?: true;
  };
}

/** Started directly, without a shell in between. */
interface Argv {
  readonly by: "argv";
  readonly cmd: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly runner?: TestRunner;
  readonly label: string;
}
interface Shell {
  readonly by: "shell";
  readonly command: string;
  readonly cwd: string;
  readonly waitForCompletion: boolean;
}
/** What is started. */
export type Execution = ExecutionPlan["run"];

interface ShownFacts {
  /** Each one is known from the command, the script or the project. */
  readonly effects: readonly string[];
  /** Whether `effects` is all there is. */
  readonly effectsKnown: boolean;
  /** Parts of the request that the command does not contain, and the like. */
  readonly notes: readonly string[];
}
export interface ShownCommand extends ShownFacts {
  /** The command as it is typed in a shell. Values that look secret are masked. */
  readonly command: string;
  /** How many values are masked in `command`. */
  readonly masked?: number;
  /** Where it starts. Relative to the workspace, with the name of its folder in front. */
  readonly cwd: string;
  /** Set by the extension for the command, names with harmless values. */
  readonly env?: readonly string[];
  /** Scripts of package.json that are started, with what npm runs around them. */
  readonly scripts?: readonly {
    readonly name: string;
    readonly text: string;
    /** Relative to the one that is asked for. */
    readonly when?: "before" | "after";
  }[];
}

export interface GitFacts {
  /** In words, one for each Git command that changes something. */
  readonly actions: readonly string[];
  readonly branch?: string;
  readonly message?: string;
  /** What a commit will contain, as Git has it now. */
  readonly files?: readonly { readonly path: string; readonly op?: string }[];
  /** There are changes to look at before saying yes. */
  readonly review?: true;
}
export interface InstallFacts {
  readonly manager: string;
  /** Empty: everything the project asks for. */
  readonly packages: readonly {
    readonly name: string;
    readonly version?: string;
  }[];
  readonly dev?: true;
  readonly global?: true;
}

/** One file of an edit, as it was sent to the editor for review. */
export interface FileChange {
  readonly path: string;
  readonly uri: string;
  readonly op: "modify" | "create" | "delete" | "rename";
  /** Lines; missing where the new text is only known in the editor. */
  readonly added?: number;
  readonly removed?: number;
  /** First line that changes, 1-based. */
  readonly line?: number;
  /** An excerpt of the change, for the eye. The whole of it is in the editor. */
  readonly hunks?: readonly DiffHunk[];
  /** Changed lines that the excerpt leaves out. */
  readonly left?: number;
}
export interface DiffHunk {
  /** Number of the first line, before and after. */
  readonly old: number;
  readonly new: number;
  /** Each with its sign in front: " ", "+" or "-". */
  readonly lines: readonly string[];
}

/**
 * An optional argument of the tools that start a command: why, in the words of the model. It is
 * taken off the arguments as soon as the call is complete (sessionSlice), so that the same command
 * with another reason is still the same call for every guard.
 */
export const PURPOSE = {
  type: "string",
  description: "Why, in a few words, for the user who approves it",
};

export const RUNNERS: Record<TestRunner, string> = {
  jest: "Jest",
  vitest: "Vitest",
  pytest: "pytest",
  go: "go test",
  cargo: "cargo test",
};

// ------------------------------------------------------------------ text of a command

/** One argument as it has to be written so that a shell passes it on unchanged. */
export function quoteArg(arg: string, windows = false): string {
  if (arg !== "" && /^[\w@%+=:,./\\-]+$/.test(arg)) {
    // a backslash is an ordinary character in a Windows path only
    if (windows || !arg.includes("\\")) return arg;
  }
  if (windows) {
    return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
  }
  return /^[^"$`\\!\n]*$/.test(arg)
    ? `"${arg}"`
    : `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function commandText(
  cmd: string,
  args: readonly string[],
  windows = false,
): string {
  return [cmd, ...args].map((a) => quoteArg(a, windows)).join(" ");
}

// ------------------------------------------------------------------ what must not be shown

/** Variables whose values say how something runs, not how to get in. */
const HARMLESS =
  /^(NODE_ENV|CI|TZ|LANG|LC_\w+|FORCE_COLOR|NO_COLOR|DEBUG|NODE_OPTIONS|TS_NODE_\w+|PYTHONPATH|RUST_BACKTRACE|RUST_LOG|GOFLAGS|CGO_ENABLED|PORT|HOST|LOG_LEVEL|\w+_(?:TYPE|MODE|ENV|LEVEL|TARGET))$/;
const MASK = "•••";

/** The text with values of environment variables, passwords and tokens replaced. */
export function maskSecrets(text: string): { text: string; masked: number } {
  let masked = 0;
  const hide = (keep: string) => {
    masked++;
    return `${keep}${MASK}`;
  };
  const VALUE = `("(?:[^"\\\\]|\\\\.)*"|'[^']*'|[^\\s;&|"']+)`;
  const out = text
    // NAME=value in front of a command or behind `export`, `env`, `cross-env`, `-e`
    .replace(
      new RegExp(
        `(^|[\\s;&|(])((?:[$]env:)?([A-Za-z_][A-Za-z0-9_]*)\\s*=\\s*)${VALUE}`,
        "g",
      ),
      (all, before: string, head: string, name: string, value: string) =>
        HARMLESS.test(name) || /^["']?\$/.test(value) || value.startsWith(MASK)
          ? all
          : /^[A-Z][A-Z0-9_]*$/.test(name) || /[$]env:/.test(head)
            ? hide(`${before}${head}`)
            : all,
    )
    // --password=x, --token x, -p for a password is not known to be one
    .replace(
      new RegExp(
        `((?<![\\w-])--?[\\w-]*(?:password|passwd|secret|token|api-?key|credentials?)(?:=|\\s+))${VALUE}`,
        "gi",
      ),
      (all, head: string, value: string) =>
        value.startsWith("-") || /^["']?\$/.test(value) || value === MASK
          ? all
          : hide(head),
    )
    // user:password@host
    .replace(
      /((?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s:/@"']*:)([^\s@"']+)(?=@)/gi,
      (all, head: string, value: string) => (value === MASK ? all : hide(head)),
    )
    .replace(
      /(authorization:\s*(?:bearer|basic)\s+)([^\s"']+)/gi,
      (_, head: string) => hide(head),
    )
    .replace(
      /AKIA[0-9A-Z]{16}|\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}|\bsk-[A-Za-z0-9_-]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
      () => hide(""),
    );
  return { text: out, masked };
}

// ------------------------------------------------------------------ folders

/** `focal-api/` for the workspace folder, `focal-api/packages/x/` below it, else the whole path. */
export function shownFolder(cwd: string, root: string | undefined): string {
  const clean = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const at = clean(cwd);
  if (!root) return at || "/";
  const base = clean(root);
  const name = base.slice(base.lastIndexOf("/") + 1);
  if (at === base) return `${name}/`;
  return at.startsWith(`${base}/`)
    ? `${name}/${at.slice(base.length + 1)}/`
    : `${at}/`;
}

// ------------------------------------------------------------------ comparing

/** Nobody changes a plan after it was made, also not by mistake. */
export function frozen<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.values(value).forEach(frozen);
    Object.freeze(value);
  }
  return value;
}
