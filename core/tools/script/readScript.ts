/**
 * A script for one run that only looks: it searches, reads outlines and follows imports, puts the
 * results together, and only what it returns goes into the conversation. For questions whose answer is
 * short and whose way there is long.
 *
 * It runs in the sandbox of the custom tools and calls the same built-in tools the model has, with the
 * same checks, settings and limits; it cannot do more than the model could with single calls. It is
 * not kept, and it is no way to write, run or fetch anything.
 */
import type { ContextItem, Tool, ToolExtras } from "../..";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames as T } from "../builtIn";
import { noteFacts } from "../callFacts";
import { createHost, HostOptions } from "../custom/host";
import {
  runScript,
  ToolCancelled,
  ToolTimeout,
} from "../custom/sandbox/sandbox";
import { readBudgetChars } from "../implementations/readBudget";
import { getProjectIndexes, indexOf } from "../projectIndex/projectIndex";
import { rankFiles } from "../projectIndex/rank";

const TIMEOUT_MS = 30_000;
const MAX_CODE = 8000;
const MAX_CALLS = 60;
const AT_ONCE = 6;
/** Runs whose single results can still be looked at. */
const KEPT_RUNS = 10;
const KEPT_CHARS = 200_000;

/** Only looks, needs no answer of the user, and is no question to the user or the task itself. */
const NOT_HERE = new Set<string>([
  T.RunReadScript,
  T.PrepareContext,
  T.CodebaseTool, // an embedding per call; the ranking has it already
  T.UpdatePlan,
  T.AskUser,
  T.GetTaskState,
  T.SaveTaskState,
  T.FindCapabilities,
  T.DraftCapability,
  T.RunWorkflow,
  T.ReadSkill,
  // no network, also where the user lets these run by themselves
  T.WebSearch,
  T.FetchUrl,
  T.SearchWeb,
  T.FetchUrlContent,
]);
export const usableIn = (tools: Tool[]): Tool[] =>
  tools.filter(
    (t) =>
      t.readonly &&
      !t.uri &&
      t.group === BUILT_IN_GROUP_NAME &&
      !NOT_HERE.has(t.function.name),
  );

/** What the script sees. The texts of the tools are taken apart here, so that it need not. */
const wrapped = (code: string) => `
const call = (context, name, args) => context.callTool(name, args);
const json = async (p) => JSON.parse(await p);
export default {
  name: "run_read_script",
  description: "one run",
  async execute(args, context) {
    const log = (...x) => context.log(...x);
    const tools = {
      call: (name, args = {}) => call(context, name, args),
      find: (request, limit = 10) => json(call(context, "#find", { request, limit })),
      imports: (path) => json(call(context, "#imports", { path })),
      importedBy: (path) => json(call(context, "#importedBy", { path })),
      declares: (path) => json(call(context, "#declares", { path })),
      read: (path, from, to) => call(context, "read_file", { filepath: path, ...(from ? { startLine: from } : {}), ...(to ? { endLine: to } : {}) }),
      symbol: (path, symbol) => call(context, "read_symbol", { filepath: path, symbol }),
      files: async (pattern) => (await call(context, "file_glob_search", { pattern })).split("\\n").map((l) => l.trim().replace(/^\\.\\//, "")).filter((l) => /^[^\\s:[]+\\.\\w+$/.test(l)),
      search: async (query, o = {}) => {
        const out = []; let path = "";
        for (const l of (await call(context, "grep_search", { query })).split("\\n")) {
          const f = /^\\.\\/(.+)$/.exec(l);
          if (f) { path = f[1]; continue; }
          const m = /^(\\d+):(.*)$/.exec(l);
          if (m && path && (!o.path || path.includes(o.path))) out.push({ path, line: Number(m[1]), text: m[2].trim().slice(0, 200) });
        }
        return out.slice(0, o.limit ?? 500);
      },
      outline: async (path) => (await call(context, "file_outline", { filepath: path })).split("\\n").flatMap((l) => {
        const m = /^\\s*(\\d+)-(\\d+)\\s+(\\S+)\\s+(.+)$/.exec(l);
        return m ? [{ from: Number(m[1]), to: Number(m[2]), kind: m[3], name: m[4] }] : [];
      }),
    };
    return await (async () => {
${code}
    })();
  },
};
`;
/** Lines of the wrapper before the first one of the script, to name the right one in an error. */
const BEFORE = wrapped("\u0000").split("\u0000")[0].split("\n").length - 1;

interface Child {
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  chars: number;
  ms: number;
  text: string;
}
const runs = new Map<string, Child[]>();
let lastRun = 0;
const running = new Map<string, AbortController>();

export const cancelReadScript = (toolCallId: string): void =>
  running.get(toolCallId)?.abort();

const shortArgs = (args: Record<string, unknown>) =>
  Object.values(args)
    .map((v) => String(typeof v === "object" ? JSON.stringify(v) : v))
    .join(", ")
    .slice(0, 60);

export async function runReadScriptImpl(
  args: any,
  extras: ToolExtras,
  callBuiltIn: HostOptions["callBuiltIn"],
): Promise<ContextItem[]> {
  if (args?.show) return [shown(String(args.show), extras)];
  const code = String(args?.code ?? "")
    .replace(/^\s*```\w*\n|\n```\s*$/g, "")
    .trim();
  if (!code)
    throw new ContinueError(
      ContinueErrorReason.InvalidArguments,
      "`code` is missing: the body of an async function that returns what you want to know.",
    );
  if (code.length > MAX_CODE)
    throw new ContinueError(
      ContinueErrorReason.InvalidArguments,
      `The script is longer than ${MAX_CODE} characters.`,
    );

  const offered = usableIn(extras.config.tools);
  const children: Child[] = [];
  const base = createHost({
    toolName: "run_read_script",
    // nothing but these tools: no files, network, programs or variables of its own
    granted: offered.map((t) => `tool:${t.function.name}`),
    extras,
    callBuiltIn,
  });
  const gate = limiter(AT_ONCE);
  const host: typeof base = async (method, given, signal) => {
    if (method !== "callTool") return base(method, given, signal);
    const [name, a] = given as [string, Record<string, unknown>];
    if (children.length >= MAX_CALLS)
      throw new Error(`more than ${MAX_CALLS} calls in one script`);
    const child: Child = {
      tool: String(name),
      args: a ?? {},
      ok: false,
      chars: 0,
      ms: 0,
      text: "",
    };
    children.push(child);
    const release = await gate();
    const began = Date.now();
    try {
      if (signal.aborted) throw new Error("cancelled");
      const text = String(name).startsWith("#")
        ? JSON.stringify(await fromGraph(String(name), child.args, extras))
        : String(await base(method, given, signal));
      Object.assign(child, {
        ok: true,
        chars: text.length,
        text: text.slice(0, KEPT_CHARS),
      });
      return text;
    } catch (e) {
      child.text = e instanceof Error ? e.message : String(e);
      throw e;
    } finally {
      child.ms = Date.now() - began;
      release();
    }
  };

  const abort = new AbortController();
  const id = extras.toolCallId ?? `script-${Date.now()}`;
  running.set(id, abort);
  const run = `S${++lastRun}`;
  const keep = () => {
    runs.set(run, children);
    for (const old of [...runs.keys()].slice(0, -KEPT_RUNS)) runs.delete(old);
  };
  try {
    const { result, logs } = await runScript({
      source: wrapped(code),
      file: "script.js",
      args: {},
      info: {},
      timeoutMs: TIMEOUT_MS,
      maxResultChars: Math.floor(
        readBudgetChars(extras.config.selectedModelByRole.chat?.contextLength) *
          0.7,
      ),
      host,
      signal: abort.signal,
    });
    keep();
    const cut = result.total > result.text.length;
    return [
      {
        name: "Script result",
        description: `${children.length} lookups`,
        content: [
          result.kind === "none"
            ? "The script returned nothing. Use `return`."
            : result.text +
              (cut
                ? `\n[Cut: ${result.text.length} of ${result.total} characters. Return less.]`
                : ""),
          ...(logs.length > 0
            ? [`Log: ${logs.join(" | ").slice(0, 600)}`]
            : []),
          summary(run, children, result.text.length),
        ].join("\n\n"),
      },
    ];
  } catch (e) {
    keep();
    const message = (e instanceof Error ? e.message : String(e)).replace(
      /script\.js:(\d+)/g,
      (_, n) => `line ${Math.max(1, Number(n) - BEFORE)}`,
    );
    if (e instanceof ToolTimeout) noteFacts(id, { timedOut: true });
    throw new ContinueError(
      e instanceof ToolTimeout
        ? ContinueErrorReason.TimedOut
        : e instanceof ToolCancelled
          ? ContinueErrorReason.Cancelled
          : ContinueErrorReason.Unspecified,
      `The script failed: ${message}${children.length > 0 ? `\n${summary(run, children, 0)}` : ""}`,
    );
  } finally {
    running.delete(id);
  }
}

/** What was looked at, with numbers under which each result can be had. */
function summary(run: string, children: Child[], returned: number): string {
  if (children.length === 0) return `(${run}: looked at nothing)`;
  const all = children.reduce((n, c) => n + c.chars, 0);
  const list = children
    .slice(0, 12)
    .map(
      (c, i) =>
        `${i + 1} ${c.tool.replace(/^#/, "graph:")}(${shortArgs(c.args)})${c.ok ? "" : " FAILED"}`,
    );
  return `(${run}: ${children.length} lookups, ${all} characters, ${Math.max(0, all - returned)} of them not shown. show="${run}.1" gives a single result: ${list.join("; ")}${children.length > 12 ? "; …" : ""})`;
}

function shown(ref: string, extras: ToolExtras): ContextItem {
  const [, run, n] = /^(S\d+)\.(\d+)$/.exec(ref) ?? [];
  const child = run ? runs.get(run)?.[Number(n) - 1] : undefined;
  if (!child)
    throw new ContinueError(
      ContinueErrorReason.InvalidArguments,
      `There is no result ${ref} any more. Make the call itself.`,
    );
  const max = readBudgetChars(
    extras.config.selectedModelByRole.chat?.contextLength,
  );
  return {
    name: "Script result",
    description: ref,
    content: `${child.tool}(${shortArgs(child.args)}):\n${child.text.slice(0, max)}${child.text.length > max ? `\n[Cut: ${max} of ${child.text.length} characters.]` : ""}`,
  };
}

async function fromGraph(
  name: string,
  a: Record<string, unknown>,
  extras: ToolExtras,
): Promise<unknown> {
  if (name === "#find") {
    const r = rankFiles(
      await getProjectIndexes(extras.ide),
      String(a.request ?? ""),
    );
    const n = Math.min(40, Number(a.limit) || 10);
    const row = (f: (typeof r.files)[0]) => ({
      path: f.path,
      why: f.reasons.map((x) => x.text),
      symbols: f.symbols,
    });
    return {
      files: r.files.slice(0, n).map(row),
      tests: r.tests.slice(0, n).map(row),
    };
  }
  const { index, path } = await indexOf(extras.ide, String(a.path ?? ""));
  if (!index.files.includes(path)) throw new Error(`${path} does not exist`);
  switch (name) {
    case "#imports":
      return unique(
        [
          ...(index.importsOf.get(path) ?? []),
          ...(index.behind.get(path) ?? []),
        ].map((e) => e.to),
      );
    case "#importedBy":
      return unique(
        [
          ...(index.importedBy.get(path) ?? []),
          ...(index.behindBy.get(path) ?? []),
        ].map((e) => e.from),
      );
    case "#declares":
      return index.facts.get(path)?.declared ?? [];
    default:
      throw new Error(`there is no ${name}`);
  }
}
const unique = (list: string[]) => [...new Set(list)];

function limiter(max: number) {
  let free = max;
  const waiting: (() => void)[] = [];
  return () =>
    new Promise<() => void>((resolve) => {
      const go = () => {
        free--;
        resolve(() => {
          free++;
          waiting.shift()?.();
        });
      };
      if (free > 0) go();
      else waiting.push(go);
    });
}
