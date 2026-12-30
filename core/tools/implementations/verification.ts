import { stripAnsi } from "../../util/ansi";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ToolImpl } from ".";
import { IDE, ToolExtras } from "../..";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import { getProjectIndex } from "../projectIndex/projectIndex";
import { OutputBuffer } from "../verification/outputBuffer";
import { killTree } from "../verification/processTree";
import {
  forModel,
  runningTests,
  testResultOf,
  type TestResult,
} from "../verification/testResult";
import {
  checkCommand,
  Command,
  condenseOutput,
  ProjectFacts,
  sanitizeRelativePaths,
  testCommand,
  VerifyKind,
} from "../verification/verify";
import { readBudgetChars } from "./readBudget";

const TIMEOUT_MS = 5 * 60_000;
/** The chat shows how a run goes on this often. */
const SHOW_EVERY_MS = 500;

/** Raw output of the last runs, in memory only. */
const MAX_LOGS = 20;
const MAX_ALL_LOGS = 20_000_000;
const logs = new Map<string, string>();
function storeLog(text: string): string {
  // long enough that an id from before a restart never means a run of now
  const id = Math.random().toString(36).slice(2, 10);
  logs.set(id, text);
  let size = [...logs.values()].reduce((n, l) => n + l.length, 0);
  for (const [old, log] of logs) {
    if (old === id || (logs.size <= MAX_LOGS && size <= MAX_ALL_LOGS)) break;
    logs.delete(old);
    size -= log.length;
  }
  return id;
}
/** As it was printed; undefined after a restart, or when many runs came after it. */
export const rawTestOutput = (id: string): string | undefined => logs.get(id);

async function projectFacts(
  ide: IDE,
): Promise<{ facts: ProjectFacts; cwd: string }> {
  const root = (await ide.getWorkspaceDirs())[0];
  if (!root) throw new Error("No workspace folder is open.");
  const index = await getProjectIndex(ide);
  const has = new Set(index.files.filter((f) => !f.includes("/")));
  const read = async (name: string) =>
    has.has(name)
      ? ide.readFile(`${root.replace(/\/$/, "")}/${name}`).catch(() => "")
      : "";

  let pkg: ProjectFacts["pkg"];
  const pj = await read("package.json");
  if (pj) {
    try {
      const j = JSON.parse(pj);
      pkg = {
        scripts: j.scripts,
        deps: Object.keys({ ...j.dependencies, ...j.devDependencies }),
      };
    } catch {
      /* invalid package.json */
    }
  }
  const lockfile = (
    ["pnpm-lock.yaml", "yarn.lock", "bun.lockb", "package-lock.json"] as const
  ).find((l) => has.has(l));
  const py = `${await read("requirements.txt")}\n${await read("pyproject.toml")}\n${await read("requirements-dev.txt")}`;
  const pythonDeps = ["pytest", "ruff", "flake8", "mypy"].filter((d) =>
    new RegExp(`\\b${d}\\b`).test(py),
  );
  return {
    facts: { pkg, lockfile, has, pythonDeps, goModule: has.has("go.mod") },
    cwd: fileURLToPath(root),
  };
}

const running = new Map<string, () => void>();
/** Of all runs: they must not outlive the extension (a window that is reloaded or closed). */
const unfinished = new Set<() => void>();
process.once("exit", () => unfinished.forEach((kill) => kill()));

/** Stops the run of this call, with everything it has started. */
export function cancelVerification(toolCallId: string): void {
  running.get(toolCallId)?.();
}

interface Finished {
  code: number | null;
  signal: string | null;
  /** Both streams in the order they came in. */
  output: OutputBuffer;
  stdout: OutputBuffer;
  stderr: OutputBuffer;
  ms: number;
  startedAt: number;
  timedOut: boolean;
  cancelled: boolean;
  startError?: string;
}

function run(
  command: Command,
  cwd: string,
  o: {
    toolCallId?: string;
    onOutput?: (r: Pick<Finished, "stdout" | "stderr" | "startedAt">) => void;
    timeoutMs?: number;
  } = {},
): Promise<Finished> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const output = new OutputBuffer();
    const stdout = new OutputBuffer();
    const stderr = new OutputBuffer();
    let timedOut = false;
    let cancelled = false;
    // argv spawn, no shell: arguments cannot be interpreted as shell syntax
    const child = spawn(command.cmd, command.args, {
      cwd,
      shell: false,
      // a group of its own: `npx` and `npm run` only start the runner, which has to end with them
      detached: process.platform !== "win32",
      env: { ...process.env, CI: "1", FORCE_COLOR: "0", NO_COLOR: "1" },
    });
    const kill = () => {
      if (child.pid !== undefined) killTree(child.pid);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, o.timeoutMs ?? TIMEOUT_MS);
    unfinished.add(kill);
    if (o.toolCallId)
      running.set(o.toolCallId, () => {
        cancelled = true;
        kill();
      });

    let lastShown = 0;
    let waiting: ReturnType<typeof setTimeout> | undefined;
    const show = () => {
      waiting = undefined;
      lastShown = Date.now();
      o.onOutput?.({ stdout, stderr, startedAt });
    };
    const listen = (stream: NodeJS.ReadableStream, own: OutputBuffer) => {
      stream.setEncoding("utf8"); // a character can be split between two chunks
      stream.on("data", (text: string) => {
        own.add(text);
        output.add(text);
        if (o.onOutput)
          waiting ??= setTimeout(
            show,
            Math.max(0, SHOW_EVERY_MS - (Date.now() - lastShown)),
          );
      });
    };
    listen(child.stdout, stdout);
    listen(child.stderr, stderr);
    if (o.onOutput) show();

    const finish = (
      code: number | null,
      signal: string | null,
      startError?: string,
    ) => {
      clearTimeout(timer);
      clearTimeout(waiting);
      unfinished.delete(kill);
      if (o.toolCallId) running.delete(o.toolCallId);
      resolve({
        code,
        signal,
        output,
        stdout,
        stderr,
        ms: Date.now() - startedAt,
        startedAt,
        timedOut,
        cancelled,
        startError,
      });
    };
    child.on("error", (e) => {
      const why = `Failed to start "${command.cmd}": ${e.message}`;
      output.add(why);
      finish(null, null, why);
    });
    child.on("close", finish);
  });
}

async function localOnly(command: Command, ide: IDE) {
  const info = await ide.getIdeInfo();
  if (info.remoteName && info.remoteName !== "local") {
    throw new ContinueError(
      ContinueErrorReason.Unspecified,
      `Not supported in remote workspaces. Ask the user to run: ${command.label}`,
    );
  }
}

const fit = (text: string, max: number, log: string) => {
  const room = max - log.length - 1;
  return `${text.length > room ? `${text.slice(0, room - 13)}\n…[truncated]` : text}\n${log}`;
};
const logNote = (id: string, size: number) =>
  `[full log: logId="${id}", ${size} chars; pass logId (and offset) to read it]`;

/** Tests: a structured result for the chat, and in short what matters of it for the model. */
async function executeTests(
  command: Command,
  cwd: string,
  maxChars: number,
  extras: Pick<ToolExtras, "ide" | "onPartialOutput" | "toolCallId">,
) {
  await localOnly(command, extras.ide);
  const { toolCallId, onPartialOutput } = extras;
  const item = (content: string, testResult: TestResult) => [
    {
      name: "Verification",
      description: command.label,
      content,
      testResult,
    },
  ];
  const about = { command: command.label, cwd, runner: command.runner };
  const res = await run(command, cwd, {
    toolCallId,
    onOutput:
      toolCallId && onPartialOutput
        ? ({ stdout, stderr, startedAt }) =>
            onPartialOutput({
              toolCallId,
              contextItems: item(
                "",
                runningTests({
                  ...about,
                  startedAt,
                  stdout: stdout.end(4000),
                  stderr: stderr.end(4000),
                }),
              ),
            })
        : undefined,
  });
  const raw = res.output.text();
  const logId = storeLog(raw);
  const result = testResultOf({
    ...about,
    stdout: res.stdout.text(),
    stderr: res.stderr.text(),
    truncated: res.stdout.truncated || res.stderr.truncated,
    exitCode: res.code,
    signal: res.signal,
    startedAt: res.startedAt,
    finishedAt: res.startedAt + res.ms,
    timedOut: res.timedOut,
    cancelled: res.cancelled,
    startError: res.startError,
    logId,
  });
  let text = forModel(result);
  // a runner whose output is not taken apart: the lines that look like a problem, as before
  if (result.parser.completeness === "none" && !res.startError) {
    const { summary, problems } = condenseOutput(raw);
    if (summary.length || problems.length)
      text = [
        text.split("\n")[0],
        ...summary,
        ...(problems.length
          ? ["Problems:", ...problems.map((p) => `  ${p}`)]
          : []),
      ].join("\n");
  }
  return item(fit(text, maxChars, logNote(logId, raw.length)), result);
}

async function execute(
  command: Command,
  cwd: string,
  maxChars: number,
  extras: Pick<ToolExtras, "ide" | "toolCallId">,
) {
  await localOnly(command, extras.ide);
  const res = await run(command, cwd, { toolCallId: extras.toolCallId });
  const raw = res.output.text();
  const clean = stripAnsi(raw);
  const { summary, problems } = condenseOutput(clean);
  const id = storeLog(raw);
  const status = res.cancelled
    ? "CANCELLED"
    : res.timedOut
      ? "TIMED OUT"
      : res.code === 0
        ? "PASSED"
        : `FAILED (exit ${res.code})`;
  const text = [
    `${command.label} → ${status} in ${(res.ms / 1000).toFixed(1)}s`,
    ...summary,
    ...(problems.length ? ["Problems:", ...problems.map((p) => `  ${p}`)] : []),
    res.code !== 0 && problems.length === 0
      ? `Last output:\n${clean.trim().split("\n").slice(-12).join("\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
  return [
    {
      name: "Verification",
      description: command.label,
      content: fit(text, maxChars, logNote(id, clean.length)),
    },
  ];
}

function readLog(args: any, maxChars: number) {
  const id = String(args.logId);
  const raw = logs.get(id);
  if (raw === undefined)
    throw new Error(
      `No stored log "${id}" (logs are kept for the last few runs only).`,
    );
  const log = stripAnsi(raw);
  const offset = Math.max(0, Math.trunc(Number(args.offset)) || 0);
  const slice = log.slice(offset, offset + maxChars);
  const more =
    offset + slice.length < log.length
      ? `\n[continue with offset=${offset + slice.length}]`
      : "";
  return [{ name: "Log", description: `log ${id}`, content: slice + more }];
}

export const runTestsImpl: ToolImpl = async (args, extras) => {
  const max = readBudgetChars(
    extras.config.selectedModelByRole.chat?.contextLength,
  );
  if (args?.logId) return readLog(args, max);
  const files = sanitizeRelativePaths(args?.files);
  const name =
    typeof args?.name === "string" && /^[\w .:\-/\[\]]{1,120}$/.test(args.name)
      ? args.name
      : undefined;
  const { facts, cwd } = await projectFacts(extras.ide);
  const cmd = testCommand(facts, files, name);
  if (!cmd)
    throw new ContinueError(
      ContinueErrorReason.Unspecified,
      "No test runner detected from the project's manifests. Ask the user for the command.",
    );
  return executeTests(cmd, cwd, max, extras);
};

export const runChecksImpl: ToolImpl = async (args, extras) => {
  const max = readBudgetChars(
    extras.config.selectedModelByRole.chat?.contextLength,
  );
  if (args?.logId) return readLog(args, max);
  const kind = String(args?.kind ?? "") as VerifyKind;
  if (!["typecheck", "lint", "build"].includes(kind))
    throw new Error('kind must be "typecheck", "lint" or "build".');
  const files = sanitizeRelativePaths(args?.files);
  const { facts, cwd } = await projectFacts(extras.ide);
  const cmd = checkCommand(facts, kind, files);
  if (!cmd)
    throw new ContinueError(
      ContinueErrorReason.Unspecified,
      `No ${kind} command found in the project's scripts/config. Ask the user for the command.`,
    );
  return execute(cmd, cwd, max, extras);
};

const TEST_FILE =
  /(\.|_)(test|spec)\.[a-z]+$|(^|\/)test_[^/]+\.py$|_test\.go$|(^|\/)(tests?|__tests__|spec)\//i;

function testTitles(content: string): string[] {
  const out: string[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length && out.length < 8; i++) {
    const m = lines[i].match(
      /^\s*(?:describe|it|test)(?:\.each)?\s*\(\s*["'`]([^"'`]{1,80})|^\s*(?:async\s+)?def\s+(test_\w+)|^func\s+(Test\w+)|^\s*#\[test\]|^\s*fn\s+(test_\w+)/,
    );
    const title = m?.[1] ?? m?.[2] ?? m?.[3] ?? m?.[4];
    if (title) out.push(`${i + 1}: ${title}`);
  }
  return out;
}

export const findTestsImpl: ToolImpl = async (args, extras) => {
  const index = await getProjectIndex(extras.ide);
  const files = sanitizeRelativePaths(args?.files);
  const symbols: string[] = (
    Array.isArray(args?.symbols)
      ? args.symbols
      : args?.symbols
        ? [args.symbols]
        : []
  )
    .map(String)
    .slice(0, 5);
  if (files.length === 0 && symbols.length === 0)
    throw new Error("Pass `files` and/or `symbols`.");

  const tests = index.files.filter((f) => TEST_FILE.test(f));
  const found = new Map<string, string[]>();
  const add = (t: string, why: string) =>
    (found.get(t) ?? found.set(t, []).get(t)!).push(why);

  for (const f of files) {
    const base = (f.split("/").pop() ?? f).replace(/\.[^.]+$/, "");
    for (const t of tests) {
      if (
        (t.split("/").pop() ?? "")
          .replace(/(\.|_)(test|spec)|^test_/g, "")
          .replace(/\.[^.]+$/, "") === base
      )
        add(t, `name matches ${f}`);
    }
    for (const e of index.importedBy.get(f) ?? []) {
      if (TEST_FILE.test(e.from))
        add(e.from, `imports ${f} (line ${e.line}, verified)`);
    }
  }
  if (symbols.length) {
    const re = new RegExp(
      `(?<![\\w$])(${symbols.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![\\w$])`,
    );
    for (const t of tests.slice(0, 400)) {
      try {
        const content = await extras.ide.readFile(
          `${index.rootUri.replace(/\/$/, "")}/${t.split("/").map(encodeURIComponent).join("/")}`,
        );
        const m = content.match(re);
        if (m) add(t, `mentions ${m[1]}`);
      } catch {
        /* skip */
      }
    }
  }
  if (found.size === 0)
    return [
      {
        name: "Tests",
        description: "find_tests",
        content: "No related tests found by name, imports or symbol mentions.",
      },
    ];

  const rows: string[] = [];
  for (const [t, why] of [...found.entries()].slice(0, 12)) {
    let titles = "";
    try {
      const content = await extras.ide.readFile(
        `${index.rootUri.replace(/\/$/, "")}/${t.split("/").map(encodeURIComponent).join("/")}`,
      );
      const list = testTitles(content);
      titles = list.length ? `\n    ${list.join("\n    ")}` : "";
    } catch {
      /* skip */
    }
    rows.push(`${t}  — ${[...new Set(why)].join("; ")}${titles}`);
  }
  return [
    {
      name: "Tests",
      description: "find_tests",
      content: `${rows.join("\n")}\n(Not run. Run only if the user asks.)`,
    },
  ];
};
