import { keepRun, stampOf } from "../verification/runs";
import { stripAnsi } from "../../util/ansi";
import { spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ToolImpl } from ".";
import { IDE, ToolExtras } from "../..";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import type { Execution } from "../approval/plan";
import type { PlanDraft } from "../approval/registry";
import { RUN_ENV, showCommand, showTests } from "../approval/showCommand";
import { BuiltInToolNames as T } from "../builtIn";
import { countOf, hashWord, wordsIn } from "../projectIndex/facts";
import { getProjectIndex, indexOf } from "../projectIndex/projectIndex";
import { noteFacts } from "../callFacts";
import { hasTestName, isTestPath, testSubject } from "../../util/testFile";
import { OutputBuffer } from "../verification/outputBuffer";
import { endsWithExtension, killTree } from "../verification/processTree";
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
  // From the disk, now: that is what the command will find. The editor can have another text (not
  // saved yet, or not noticed yet that the file has changed).
  const cwd = root.startsWith("file:") ? fileURLToPath(root) : undefined;
  const names = cwd
    ? await readdir(cwd)
    : (await ide.listDir(root)).map(([name]) => name);
  const has = new Set(names);
  const read = async (name: string) => {
    if (!has.has(name)) return "";
    return (
      cwd
        ? readFile(join(cwd, name), "utf8")
        : ide.readFile(`${root.replace(/\/$/, "")}/${name}`)
    ).catch(() => "");
  };

  let pkg: ProjectFacts["pkg"];
  const pj = await read("package.json");
  if (pj) {
    try {
      const j = JSON.parse(pj);
      pkg = {
        name: typeof j.name === "string" ? j.name : undefined,
        jest: j.jest,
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
    cwd: cwd ?? decodeURIComponent(new URL(root).pathname),
  };
}

/** So long the streams may stay open once the runner itself has ended. */
const LEFT_OPEN_MS = 2000;

const running = new Map<string, () => void>();

/** Stops the run of this call, with everything it has started. */
export function cancelVerification(toolCallId: string): void {
  running.get(toolCallId)?.();
}

/** What is started, as the approval has it. */
type Started = Pick<
  Extract<Execution, { by: "argv" }>,
  "cmd" | "args" | "label" | "runner"
>;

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
  command: Started,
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
    const child = spawn(command.cmd, [...command.args], {
      cwd,
      shell: false,
      // a group of its own: `npx` and `npm run` only start the runner, which has to end with them
      detached: process.platform !== "win32",
      env: { ...process.env, ...RUN_ENV },
    });
    const kill = () => {
      if (child.pid !== undefined)
        noteFacts(o.toolCallId, { processesEnded: killTree(child.pid) });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      noteFacts(o.toolCallId, { timedOut });
      kill();
    }, o.timeoutMs ?? TIMEOUT_MS);
    const over = endsWithExtension(kill);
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

    let done = false;
    let leftOpen: ReturnType<typeof setTimeout> | undefined;
    const finish = (
      code: number | null,
      signal: string | null,
      startError?: string,
    ) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(waiting);
      clearTimeout(leftOpen);
      over();
      if (o.toolCallId) running.delete(o.toolCallId);
      const missing =
        /npx canceled due to missing packages[^[]*\["([^"]+)"/.exec(
          stderr.text(),
        )?.[1];
      if (missing) {
        const said = `\n${missing.replace(/(?<=.)@.*$/, "")} is not installed in this project, so nothing was run. Nothing was downloaded either: ask the user to install the dependencies.\n`;
        output.add(said);
        stderr.add(said);
      }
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
    // The runner has ended, and something it started keeps the streams open (a server of a test):
    // the result is there, and what is left is ended with the run.
    child.on("exit", (code, signal) => {
      leftOpen = setTimeout(() => {
        finish(code, signal);
        kill();
      }, LEFT_OPEN_MS);
    });
    child.on("close", finish);
  });
}

async function localOnly(command: Pick<Command, "label">, ide: IDE) {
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
  command: Started,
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
  keepRun(
    result,
    await getProjectIndex(extras.ide)
      .then((index) => stampOf(extras.ide, index, result))
      .catch(() => ""),
  );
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
  command: Started,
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

const CHECK_TITLE: Record<VerifyKind, string> = {
  typecheck: "Run type check",
  lint: "Run linter",
  build: "Run build",
};

/** What `run_tests` or `run_checks` with these arguments starts. Nothing is started here. */
export async function planVerification(
  tool: T.RunTests | T.RunChecks,
  args: any,
  ide: IDE,
): Promise<PlanDraft> {
  if (args?.logId) {
    return {
      tool,
      kind: "log",
      title: "Read earlier output",
      approve: "Approve",
      run: { by: "none" },
      shown: {
        effects: ["Reads what an earlier run has printed. Nothing is started."],
        effectsKnown: true,
        notes: [],
      },
    };
  }
  const files = sanitizeRelativePaths(args?.files);
  const { facts, cwd } = await projectFacts(ide);
  let command: Command | undefined;
  let title: string;
  const notes: string[] = [];
  if (tool === T.RunTests) {
    title = "Run tests";
    const name =
      typeof args?.name === "string" &&
      /^[\w .:\-/\[\]]{1,120}$/.test(args.name)
        ? args.name
        : undefined;
    if (!name && typeof args?.name === "string" && args.name.trim())
      notes.push(
        `The filter "${args.name.trim().slice(0, 80)}" is not used: it has characters that are not passed on. All tests of the target run.`,
      );
    command = testCommand(facts, files, name);
    if (!command)
      throw new ContinueError(
        ContinueErrorReason.Unspecified,
        "No test runner detected from the project's manifests. Ask the user for the command.",
      );
  } else {
    const kind = String(args?.kind ?? "") as VerifyKind;
    if (!["typecheck", "lint", "build"].includes(kind))
      throw new Error('kind must be "typecheck", "lint" or "build".');
    title = CHECK_TITLE[kind];
    command = checkCommand(facts, kind, files);
    if (!command)
      throw new ContinueError(
        ContinueErrorReason.Unspecified,
        `No ${kind} command found in the project's scripts/config. Ask the user for the command.`,
      );
    if (files.length && !command.targets?.length)
      notes.push("The command takes no files: all of the project is checked.");
  }
  await localOnly(command, ide);
  const run = {
    by: "argv" as const,
    cmd: command.cmd,
    args: command.args,
    cwd,
    ...(command.runner ? { runner: command.runner } : {}),
    label: command.label,
  };
  const about = { tool, title, approve: "Approve & Run", run };
  const said = [...notes, ...(command.leftOut ?? [])];
  return tool === T.RunTests
    ? { ...about, kind: "tests", shown: showTests(command, facts, cwd, said) }
    : {
        ...about,
        kind: "checks",
        shown: {
          ...showCommand(command, facts, cwd, false, said),
          ...(command.targets?.length ? { targets: command.targets } : {}),
        },
      };
}

/** The approved plan, or for a call that nobody was asked about, one made now. */
async function planOf(
  tool: T.RunTests | T.RunChecks,
  args: any,
  extras: ToolExtras,
): Promise<Extract<Execution, { by: "argv" }>> {
  const { run } =
    extras.plan ?? (await planVerification(tool, args, extras.ide));
  if (run.by !== "argv") throw new Error("There is nothing to run.");
  return run;
}

export const runTestsImpl: ToolImpl = async (args, extras) => {
  const max = readBudgetChars(
    extras.config.selectedModelByRole.chat?.contextLength,
  );
  if (args?.logId) return readLog(args, max);
  const plan = await planOf(T.RunTests, args, extras);
  return executeTests(plan, plan.cwd, max, extras);
};

export const runChecksImpl: ToolImpl = async (args, extras) => {
  const max = readBudgetChars(
    extras.config.selectedModelByRole.chat?.contextLength,
  );
  if (args?.logId) return readLog(args, max);
  const plan = await planOf(T.RunChecks, args, extras);
  return execute(plan, plan.cwd, max, extras);
};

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

const MOST_TESTS = 12;
const SUPPORT =
  /(?:^|[/._-])(?:seeds?|fixtures?|factor(?:y|ies)|mocks?|stubs?|builders?|helpers?|__init__|conftest|setup|utils?)(?=[/._-])/i;

export const findTestsImpl: ToolImpl = async (args, extras) => {
  const files = sanitizeRelativePaths(args?.files);
  const { index } = files[0]
    ? await indexOf(extras.ide, files[0])
    : { index: await getProjectIndex(extras.ide) };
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

  // fixtures and helpers stand between the tests and are none
  const tests = index.files.filter(
    (f) => hasTestName(f) || (isTestPath(f) && !SUPPORT.test(f)),
  );
  const found = new Map<string, { why: string[]; weight: number }>();
  const add = (t: string, why: string, weight: number) => {
    const e = found.get(t) ?? found.set(t, { why: [], weight: 0 }).get(t)!;
    if (!e.why.includes(why)) {
      e.why.push(why);
      e.weight += weight;
    }
  };
  const folderOf = (p: string) => p.slice(0, p.lastIndexOf("/") + 1);

  for (const f of files) {
    const base = (f.split("/").pop() ?? f).replace(/\.[^.]+$/, "");
    // orders.service.ts: orders.e2e-spec.ts is about it too, a little less surely
    const wide = base.split(".")[0];
    for (const t of tests) {
      const subject = testSubject(t);
      if (subject !== base && (subject !== wide || wide.length < 4)) continue;
      const near =
        folderOf(t).startsWith(folderOf(f)) ||
        folderOf(f).startsWith(
          folderOf(t).replace(/(?:__tests__|tests?)\/$/, ""),
        );
      add(t, `name matches ${f}`, (subject === base ? 4 : 2) + (near ? 4 : 0));
    }
    const users = [
      ...(index.importedBy.get(f) ?? []),
      ...(index.behindBy.get(f) ?? []),
    ];
    for (const e of users) {
      if (isTestPath(e.from))
        add(e.from, `imports ${f} (line ${e.line}, verified)`, 6);
    }
    // an e2e test imports the module, which has the controller, which has the service
    for (const u of users.filter((e) => !isTestPath(e.from)).slice(0, 12))
      for (const e of [
        ...(index.importedBy.get(u.from) ?? []),
        ...(index.behindBy.get(u.from) ?? []),
      ])
        if (isTestPath(e.from) && !found.has(e.from))
          add(
            e.from,
            `imports ${u.from}, which imports ${f} (verified; whether it runs this code is not known)`,
            1,
          );
  }
  if (symbols.length) {
    const re = new RegExp(
      `(?<![\\w$])(${symbols.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![\\w$])`,
    );
    // the index knows which files have the words of these names; only those are opened
    const having = tests.filter((t) => {
      const words = index.facts.get(t)?.words;
      return (
        words &&
        symbols.some((s) =>
          wordsIn(s).every((w) => countOf(words, hashWord(w)) > 0),
        )
      );
    });
    for (const t of having.slice(0, 200)) {
      try {
        const content = await extras.ide.readFile(
          `${index.rootUri.replace(/\/$/, "")}/${t.split("/").map(encodeURIComponent).join("/")}`,
        );
        const m = content.match(re);
        if (m) add(t, `mentions ${m[1]}`, 3);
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
  // what is about these files before what only reaches them over others
  const best = [...found].sort(
    ([a, x], [b, y]) => y.weight - x.weight || (a < b ? -1 : 1),
  );
  for (const [t, { why }] of best.slice(0, MOST_TESTS)) {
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
    rows.push(`${t}  — ${why.join("; ")}${titles}`);
  }
  return [
    {
      name: "Tests",
      description: "find_tests",
      content: `${rows.join("\n")}${best.length > MOST_TESTS ? `\n${best.length - MOST_TESTS} more are not shown; these fit best.` : ""}\n(Not run. Run only if the user asks.)`,
    },
  ];
};
