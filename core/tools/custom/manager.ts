/**
 * Finds the user's tools, keeps them up to date and runs them. The only state besides the loaded
 * scripts is the user's decisions (trustStore.ts). Everything the rest of the extension needs is a
 * list of ordinary `Tool`s for the config and `run`, which callTool uses for their `custom:` address.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { ContextItem, IDE, Tool, ToolExtras } from "../..";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { getContinueGlobalPath } from "../../util/paths";
import { BuiltInToolNames } from "../builtIn";
import { noteFacts } from "../callFacts";
import { readBudgetChars } from "../implementations/readBudget";
import { createHost, HostOptions } from "./host";
import {
  isReadOnly,
  missingPermissions,
  parsePermissions,
} from "./permissions";
import {
  describeScript,
  logsOf,
  runScript,
  ToolCancelled,
  ToolTimeout,
} from "./sandbox/sandbox";
import { checkArguments, schemaProblems } from "./schema";
import { starterScript } from "./template";
import { readTrust, writeTrust } from "./trustStore";
import {
  CUSTOM_TOOL_API_VERSION,
  CUSTOM_TOOL_GROUP,
  CustomToolInfo,
  CustomToolList,
  CustomToolRun,
  CustomToolSource,
  CustomToolStatus,
  FILES_WRITTEN,
  Permission,
} from "./types";

const MAX_DEPTH = 3;
const MAX_FILES = 100;
const MAX_SCRIPT_BYTES = 256 * 1024;
const MAX_DESCRIPTION = 1000;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 300_000;
const DEBOUNCE_MS = 150;
const LOADING_AT_ONCE = 4;
const NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
export const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const SCRIPT = /\.m?js$/;
/** Files somebody may expect to work; they are listed with the reason why they do not. */
const NOT_SUPPORTED = /\.(lua|ts|mts|cjs|py)$/;

export interface Definition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  permissions: Permission[];
  timeoutMs: number;
  version?: string;
  metadata?: Record<string, unknown>;
}

/** One version of a script. Replaced as a whole on a change, so a run keeps the one it started with. */
interface Script {
  path: string;
  source: CustomToolSource;
  stamp: string;
  text: string;
  hash: string;
  definition?: Definition;
  problem?: string;
}

interface Stats {
  runs: number;
  failures: number;
  lastRun?: CustomToolRun;
}

export interface CustomToolDirectory {
  path: string;
  source: CustomToolSource;
}

const URI_PREFIX = "custom://tool/";
export const customToolUri = (file: string) =>
  `${URI_PREFIX}${encodeURIComponent(file)}`;
export const customToolPath = (uri: string) =>
  decodeURIComponent(uri.slice(URI_PREFIX.length));

const RESERVED = new Set<string>(Object.values(BuiltInToolNames));

export class CustomToolManager {
  private static instance: CustomToolManager | undefined;
  static getInstance(): CustomToolManager {
    return (this.instance ??= new CustomToolManager());
  }

  /** The offered tools changed outside a config load: the config has to be loaded again. */
  onChange: (() => void | Promise<unknown>) | undefined;

  private directories: CustomToolDirectory[] = [];
  private scripts = new Map<string, Script>();
  private stats = new Map<string, Stats>();
  private running = new Map<string, AbortController>();
  private runningFile = new Map<string, string>();
  private watchers = new Map<string, fs.FSWatcher>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  /** Names of tools that are neither built in nor ours (MCP), from the last config load. */
  private foreign = new Set<string>();

  // ------------------------------------------------------------- where to look

  /**
   * `extra` comes from `customTools.directories` in config.yaml: a relative path belongs to the
   * workspace, an absolute one or `~/…` to the user.
   */
  async setDirectories(ide: IDE, extra: string[] = []): Promise<void> {
    const roots = (await ide.getWorkspaceDirs())
      .filter((d) => d.startsWith("file:"))
      .map((d) => fileURLToPath(d));
    const found: CustomToolDirectory[] = [
      { path: path.join(getContinueGlobalPath(), "tools"), source: "user" },
    ];
    for (const dir of extra) {
      if (dir === "~" || dir.startsWith("~/") || path.isAbsolute(dir))
        found.push({
          path: path.resolve(dir.replace(/^~/, os.homedir())),
          source: "user",
        });
    }
    for (const root of roots)
      for (const dir of [".continue/tools", ...extra])
        if (!path.isAbsolute(dir) && !dir.startsWith("~"))
          found.push({ path: path.resolve(root, dir), source: "workspace" });
    // an "absolute" folder inside the workspace comes with the repository, whatever it is called
    for (const d of found)
      if (roots.some((r) => (d.path + path.sep).startsWith(r + path.sep)))
        d.source = "workspace";
    this.directories = found.filter(
      (d, i) => found.findIndex((x) => x.path === d.path) === i,
    );
  }

  private filesIn(dir: string): string[] {
    const out: string[] = [];
    const walk = (at: string, depth: number) => {
      let names: string[];
      try {
        names = fs.readdirSync(at).sort();
      } catch {
        return;
      }
      for (const name of names) {
        if (name.startsWith(".") || name === "node_modules") continue;
        const file = path.join(at, name);
        try {
          // links count as what they point to: a home may be managed that way
          const s = fs.statSync(file);
          if (s.isDirectory()) {
            if (depth < MAX_DEPTH) walk(file, depth + 1);
          } else if (SCRIPT.test(name) || NOT_SUPPORTED.test(name)) {
            if (out.length < MAX_FILES) out.push(file);
          }
        } catch {
          /* a dangling link */
        }
      }
    };
    walk(dir, 1);
    return out;
  }

  // ------------------------------------------------------------------- loading

  /**
   * Looks for new, changed and removed scripts and loads only those. Returns whether what is offered
   * to the model is different now. Cheap when nothing changed: one stat per script.
   */
  refresh(): Promise<boolean> {
    const next = this.queue.then(() => this.load());
    this.queue = next.catch(() => {});
    return next;
  }

  private async load(): Promise<boolean> {
    const before = this.offered();
    const found = new Map<string, CustomToolSource>();
    for (const d of this.directories)
      for (const file of this.filesIn(d.path))
        if (!found.has(file)) found.set(file, d.source);

    for (const file of [...this.scripts.keys()])
      if (!found.has(file)) {
        this.scripts.delete(file);
        this.stats.delete(file);
      }

    const changed = [...found].filter(
      ([file]) => this.scripts.get(file)?.stamp !== stampOf(file),
    );
    for (let i = 0; i < changed.length; i += LOADING_AT_ONCE)
      await Promise.all(
        changed.slice(i, i + LOADING_AT_ONCE).map(async ([file, source]) => {
          const script = await loadScript(file, source);
          if (script) this.scripts.set(file, script);
          else this.scripts.delete(file);
        }),
      );
    // precedence is the order of the directories
    this.scripts = new Map(
      [...found.keys()].flatMap((f) => {
        const s = this.scripts.get(f);
        return s ? [[f, s]] : [];
      }),
    );
    this.watch();
    return this.offered() !== before;
  }

  /** What a model request depends on. */
  private offered(): string {
    return JSON.stringify(
      this.list()
        .tools.filter((t) => t.status === "ready")
        .map((t) => [
          t.path,
          t.name,
          t.description,
          t.parameters,
          t.permissions,
        ]),
    );
  }

  // ------------------------------------------------------------------ watching

  private watch() {
    const wanted = new Set<string>();
    for (const { path: dir } of this.directories) {
      // the parent, too: the directory may appear later, or be a link that is replaced
      const parent = path.dirname(dir);
      if (fs.existsSync(parent)) wanted.add(parent);
      else if (fs.existsSync(path.dirname(parent)))
        wanted.add(path.dirname(parent));
      if (fs.existsSync(dir)) wanted.add(dir);
    }
    for (const file of this.scripts.keys()) wanted.add(path.dirname(file));
    for (const [dir, w] of this.watchers)
      if (!wanted.has(dir)) {
        w.close();
        this.watchers.delete(dir);
      }
    for (const dir of wanted) {
      if (this.watchers.has(dir)) continue;
      try {
        const w = fs.watch(dir, { persistent: false }, (_, name) =>
          this.touched(dir, name),
        );
        w.on("error", () => {
          w.close();
          this.watchers.delete(dir);
        });
        this.watchers.set(dir, w);
      } catch {
        /* no watcher left: `Reload` and the next config load still find changes */
      }
    }
  }

  private touched(dir: string, name: string | Buffer | null) {
    const file = name ? path.join(dir, String(name)) : dir;
    const ours = this.directories.some(
      (d) =>
        file === d.path ||
        file.startsWith(d.path + path.sep) ||
        d.path.startsWith(file + path.sep),
    );
    if (!ours) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.reload(), DEBOUNCE_MS);
  }

  /** Loads what changed and tells the config about it. */
  async reload(file?: string): Promise<void> {
    if (file) this.scripts.delete(file); // read again even if it looks the same
    await this.refresh();
    this.onChange?.();
  }

  dispose() {
    clearTimeout(this.timer);
    for (const w of this.watchers.values()) w.close();
    this.watchers.clear();
    for (const c of this.running.values()) c.abort();
    this.scripts.clear();
    this.stats.clear();
    this.directories = [];
    this.onChange = undefined;
  }

  // -------------------------------------------------------------- what there is

  /** All scripts with their state, in order of precedence. */
  list(): CustomToolList {
    const trust = readTrust();
    const names = new Map<string, string>();
    const tools = [...this.scripts.values()].map((s): CustomToolInfo => {
      const d = s.definition;
      const entry = trust[s.path];
      const granted = entry?.decision === "approved" ? entry.permissions : [];
      const newPermissions = d
        ? entry?.decision === "approved"
          ? missingPermissions(d.permissions, granted)
          : d.permissions
        : [];
      // The code of a workspace changes with every `git pull`, and what the agent has written was
      // approved as it was shown: there other code is approved again. A script that the user keeps
      // in their own folder is theirs to change; only more permissions are asked about.
      const pinned = s.source === "workspace" || !!entry?.pinned;
      let status: CustomToolStatus = "ready";
      let problem = s.problem;
      const owner = d && names.get(d.name);
      if (!d) status = "invalid";
      else if (RESERVED.has(d.name) || this.foreign.has(d.name)) {
        status = "conflict";
        problem = `The name "${d.name}" belongs to ${RESERVED.has(d.name) ? "a built-in tool" : "an MCP tool"}. Give the script another name.`;
      } else if (owner) {
        status = "conflict";
        problem = `The name "${d.name}" is already used by ${owner}, which comes first. Rename one of them.`;
      } else if (entry?.disabled) status = "disabled";
      else if (
        entry?.decision === "rejected" &&
        // asked again only if it is something else now
        (pinned
          ? entry.hash === s.hash
          : missingPermissions(d.permissions, entry.permissions).length === 0)
      )
        status = "rejected";
      else if (
        entry?.decision !== "approved" ||
        newPermissions.length > 0 ||
        (pinned && entry.hash !== s.hash)
      )
        status = "needs-approval";
      if (d && status !== "conflict") names.set(d.name, s.path);
      const stats = this.stats.get(s.path);
      return {
        path: s.path,
        uri: pathToFileURL(s.path).toString(),
        source: s.source,
        language: "JavaScript",
        status,
        problem,
        name: d?.name ?? path.basename(s.path),
        description: d?.description,
        parameters: d?.parameters,
        permissions: d?.permissions ?? [],
        newPermissions,
        timeoutMs: d?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        hash: s.hash,
        version: d?.version,
        changedSinceApproval:
          entry?.decision === "approved" && entry.hash !== s.hash,
        pinned,
        metadata: d?.metadata,
        runs: stats?.runs ?? 0,
        failures: stats?.failures ?? 0,
        lastRun: stats?.lastRun,
      };
    });
    return {
      tools,
      directories: this.directories.map((d) => ({
        ...d,
        exists: fs.existsSync(d.path),
      })),
    };
  }

  /** The tools the model may be offered, next to the ones that have these names already. */
  toolsFor(others: Tool[]): Tool[] {
    this.foreign = new Set(
      others.map((t) => t.function.name).filter((n) => !RESERVED.has(n)),
    );
    return this.list()
      .tools.filter((t) => t.status === "ready")
      .map((t) => {
        const readonly = isReadOnly(t.permissions);
        return {
          type: "function",
          function: {
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          },
          displayTitle: t.name,
          wouldLikeTo: `run the custom tool ${t.name}`,
          isCurrently: `running the custom tool ${t.name}`,
          hasAlready: `ran the custom tool ${t.name}`,
          readonly,
          isInstant: false,
          uri: customToolUri(t.path),
          group: CUSTOM_TOOL_GROUP,
          defaultToolPolicy: readonly
            ? "allowedWithoutPermission"
            : "allowedWithPermission",
        };
      });
  }

  // ----------------------------------------------------------------- decisions

  private script(file: string): Script & { definition: Definition } {
    const s = this.scripts.get(file);
    if (!s?.definition) throw new Error(`${file} is not a loaded custom tool`);
    return s as Script & { definition: Definition };
  }

  /**
   * The user's answer. `seen` are the permissions that were shown to them: if the script asks for
   * others by now, or is not the code of that moment, nothing is approved.
   */
  async decide(
    file: string,
    approve: boolean,
    seen: Permission[],
    hash?: string,
    pin?: boolean,
  ): Promise<void> {
    await this.refresh();
    const s = this.script(file);
    if (
      approve &&
      (missingPermissions(s.definition.permissions, seen).length > 0 ||
        (hash !== undefined && hash !== s.hash))
    )
      throw new Error("The script has changed since. Review it again.");
    writeTrust(file, {
      decision: approve ? "approved" : "rejected",
      permissions: s.definition.permissions,
      hash: s.hash,
      ...((pin ?? readTrust()[file]?.pinned) && { pinned: true }),
      at: Date.now(),
    });
    this.onChange?.();
  }

  /** The script is being taken away or replaced: what still runs of it ends, its approval is void. */
  forget(file: string): void {
    for (const [id, of] of this.runningFile)
      if (of === file) this.running.get(id)?.abort();
    writeTrust(file, undefined);
  }

  setEnabled(file: string, enabled: boolean): void {
    const entry = readTrust()[file];
    if (!entry) throw new Error("Approve the tool first.");
    writeTrust(file, { ...entry, disabled: enabled ? undefined : true });
    this.onChange?.();
  }

  /** Writes a starter file, which then shows up like any other script. Never overwrites one. */
  async create(name: string, source: CustomToolSource): Promise<string> {
    if (!NAME.test(name)) throw new Error(nameProblem(name));
    if (RESERVED.has(name) || this.foreign.has(name))
      throw new Error(`"${name}" is the name of another tool.`);
    const dir = this.directories.find((d) => d.source === source);
    if (!dir)
      throw new Error(
        "Open a local folder first, or create the tool for all workspaces.",
      );
    const file = path.join(dir.path, `${name}.js`);
    fs.mkdirSync(dir.path, { recursive: true });
    fs.writeFileSync(file, starterScript(name), { flag: "wx" });
    await this.reload();
    return file;
  }

  // ------------------------------------------------------------------- running

  /** Ends a running tool, with the programs and requests it started. */
  cancel(toolCallId: string): boolean {
    const c = this.running.get(toolCallId);
    c?.abort();
    return !!c;
  }

  async run(
    file: string,
    given: Record<string, unknown>,
    extras: ToolExtras,
    callBuiltIn: HostOptions["callBuiltIn"],
  ): Promise<ContextItem[]> {
    // a change the watcher has not reported yet counts, too
    if (await this.refresh()) this.onChange?.();
    const name = extras.tool.function.name;
    const info = this.list().tools.find((t) => t.path === file);
    if (!info || info.status !== "ready" || info.name !== name)
      throw new ContinueError(
        ContinueErrorReason.Unspecified,
        `The custom tool ${name} is not available: ${
          !info
            ? "its script is gone"
            : info.name !== name
              ? `its script now defines ${info.name}`
              : (info.problem ??
                (info.status === "needs-approval"
                  ? "the user has to approve it first"
                  : `it is ${info.status}`))
        }. Go on without it.`,
      );
    const script = this.script(file);
    const { definition } = script;
    const { args, problems } = checkArguments(definition.parameters, given);
    if (problems.length > 0)
      throw new ContinueError(
        ContinueErrorReason.InvalidArguments,
        `${name} was not run, its arguments are wrong: ${problems.join("; ")}.`,
      );

    const abort = new AbortController();
    const id = extras.toolCallId ?? `run-${Date.now()}`;
    this.running.set(id, abort);
    this.runningFile.set(id, file);
    const startedAt = Date.now();
    const written = new Set<string>();
    const finish = (error: string | undefined, logs: string[]) => {
      this.running.delete(id);
      this.runningFile.delete(id);
      const s = this.stats.get(file) ?? { runs: 0, failures: 0 };
      this.stats.set(file, {
        runs: s.runs + 1,
        failures: s.failures + (error ? 1 : 0),
        lastRun: {
          at: startedAt,
          durationMs: Date.now() - startedAt,
          ok: !error,
          error,
          logs,
        },
      });
    };
    try {
      const { result, logs } = await runScript({
        source: script.text,
        file: path.basename(file),
        args,
        info: await contextInfo(extras, definition.permissions),
        timeoutMs: definition.timeoutMs,
        maxResultChars: readBudgetChars(
          extras.config.selectedModelByRole.chat?.contextLength,
        ),
        host: createHost({
          toolName: name,
          granted: definition.permissions, // all of them are approved, or it were not ready
          extras,
          onWrite: (f) => written.add(f),
          callBuiltIn,
        }),
        signal: abort.signal,
      });
      finish(undefined, logs);
      const cut = result.total > result.text.length;
      return [
        {
          name,
          description: `JavaScript · ${duration(Date.now() - startedAt)}`,
          content:
            result.kind === "none"
              ? "The tool finished and returned nothing."
              : `${result.text}${cut ? `\n[Cut: ${result.text.length} of ${result.total} characters are shown. Ask the tool for less.]` : ""}`,
        },
        ...(written.size > 0
          ? [
              {
                name: FILES_WRITTEN,
                description: [...written].join("\n"),
                content: `[${FILES_WRITTEN}: ${[...written].join(", ")}]`,
              },
            ]
          : []),
      ];
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      finish(message, logsOf(e));
      if (e instanceof ToolTimeout) noteFacts(id, { timedOut: true });
      throw new ContinueError(
        e instanceof ToolTimeout
          ? ContinueErrorReason.TimedOut
          : e instanceof ToolCancelled
            ? ContinueErrorReason.Cancelled
            : ContinueErrorReason.Unspecified,
        `The custom tool ${name} failed: ${message}${written.size > 0 ? `\nBefore that it had written ${[...written].join(", ")}.` : ""}`,
      );
    }
  }
}

const duration = (ms: number) =>
  ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;

/** The plain values of the context object. Nothing about the conversation, models or settings. */
async function contextInfo(extras: ToolExtras, granted: Permission[]) {
  const root = (await extras.ide.getWorkspaceDirs())[0];
  const workspace = root?.startsWith("file:") ? fileURLToPath(root) : root;
  let currentFile: string | undefined;
  if (granted.includes("read")) {
    const open = (await extras.ide.getCurrentFile().catch(() => undefined))
      ?.path;
    const file = open?.startsWith("file:") ? fileURLToPath(open) : open;
    if (file && workspace && file.startsWith(workspace + path.sep))
      currentFile = path.relative(workspace, file).split(path.sep).join("/");
  }
  return {
    apiVersion: CUSTOM_TOOL_API_VERSION,
    workspace,
    currentFile,
    taskId: extras.ledgerId,
    env: Object.fromEntries(
      granted
        .filter((p) => p.startsWith("env:"))
        .map((p) => [p.slice(4), process.env[p.slice(4)]]),
    ),
  };
}

/** Changes with the content of a file, also where every file has the same time (a Nix store). */
function stampOf(file: string): string {
  try {
    const s = fs.statSync(file);
    return `${s.mtimeMs}:${s.size}:${s.ino}:${fs.realpathSync(file)}`;
  } catch {
    return "-";
  }
}

const nameProblem = (name: unknown) =>
  `name ${JSON.stringify(name)} is not usable: a letter first, then letters, digits, _ or -, at most 64 characters`;

async function loadScript(
  file: string,
  source: CustomToolSource,
): Promise<Script | undefined> {
  const stamp = stampOf(file);
  let text: string;
  try {
    if (fs.statSync(file).size > MAX_SCRIPT_BYTES)
      return {
        ...{ path: file, source, stamp, text: "", hash: "" },
        problem: `The file is larger than ${MAX_SCRIPT_BYTES / 1024} kB.`,
      };
    text = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const hash = createHash("sha256").update(text).digest("hex");
  const script: Script = { path: file, source, stamp, text, hash };
  if (!SCRIPT.test(file))
    return {
      ...script,
      problem: "Custom tools are written in JavaScript, in a .js file.",
    };
  return { ...script, ...(await understandScript(text, path.basename(file))) };
}

/** What a script defines, or everything that is wrong with it. Nothing of it is run. */
export async function understandScript(
  text: string,
  file: string,
): Promise<{ definition?: Definition; problem?: string }> {
  try {
    const raw = await describeScript(text, file);
    const problems: string[] = [];
    if (typeof raw.name !== "string" || !NAME.test(raw.name))
      problems.push(nameProblem(raw.name));
    if (typeof raw.description !== "string" || !raw.description.trim())
      problems.push("description is missing; the model decides by it");
    else if (raw.description.length > MAX_DESCRIPTION)
      problems.push(`description is longer than ${MAX_DESCRIPTION} characters`);
    if (!raw.hasExecute) problems.push("execute must be a function");
    const parameters = raw.parameters ?? { type: "object", properties: {} };
    problems.push(...schemaProblems(parameters));
    const { permissions, problems: wrong } = parsePermissions(raw.permissions);
    problems.push(...wrong);
    if (
      raw.timeoutMs !== undefined &&
      !(Number(raw.timeoutMs) > 0 && Number(raw.timeoutMs) <= MAX_TIMEOUT_MS)
    )
      problems.push(`timeoutMs must be between 1 and ${MAX_TIMEOUT_MS}`);
    if (
      raw.apiVersion !== undefined &&
      raw.apiVersion !== CUSTOM_TOOL_API_VERSION
    )
      problems.push(
        `apiVersion ${JSON.stringify(raw.apiVersion)} is not supported; this extension has version ${CUSTOM_TOOL_API_VERSION}`,
      );
    if (raw.version !== undefined && !VERSION.test(String(raw.version)))
      problems.push('version must look like "1.0.0"');
    if (raw.unknownKeys.length > 0)
      problems.push(
        `unknown field ${raw.unknownKeys.join(", ")}; put your own data in metadata`,
      );
    if (problems.length > 0) return { problem: `${problems.join(". ")}.` };
    return {
      definition: {
        name: raw.name as string,
        description: (raw.description as string).trim(),
        parameters: parameters as Record<string, unknown>,
        permissions,
        timeoutMs: Number(raw.timeoutMs) || DEFAULT_TIMEOUT_MS,
        version: raw.version === undefined ? undefined : String(raw.version),
        metadata: raw.metadata as Record<string, unknown> | undefined,
      },
    };
  } catch (e) {
    return { problem: e instanceof Error ? e.message : String(e) };
  }
}
