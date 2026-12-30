/**
 * What a test run said, in one form for every runner: for the chat, and in short for the model.
 *
 * Whether the run succeeded is decided by the exit code of the process. What the runner printed is
 * read here for the details, by fixed rules; what is not there stays `null`, and if the two do not
 * agree, that is said. Pure: no process, no model.
 */
import { stripAnsi } from "../../util/ansi";

export type TestStatus =
  | "running"
  | "passed"
  | "failed"
  | "cancelled"
  | "timed_out"
  | "no_tests"
  | "unknown";
export type TestRunner = "jest" | "vitest" | "pytest" | "go" | "cargo";

export interface TestLocation {
  /** Relative to `cwd` where it is below it. */
  file: string;
  line: number;
  column?: number;
}
export interface TestFailure {
  file: string | null;
  /** The describe blocks around it, from the outside in. */
  suites: string[];
  /** null: the file could not be run at all. */
  name: string | null;
  message: string;
  stack: string | null;
  location: TestLocation | null;
}
export interface TestCase {
  name: string;
  status: "passed" | "failed" | "skipped";
}
export interface TestFile {
  file: string;
  status: "passed" | "failed" | "skipped";
  tests: TestCase[];
}
export interface TestCounts {
  total: number | null;
  passed: number | null;
  failed: number | null;
  /** Skipped, pending and todo. */
  skipped: number | null;
}

export interface TestResult {
  version: 1;
  status: TestStatus;
  command: string;
  cwd: string;
  exitCode: number | null;
  signal: string | null;
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  runner: TestRunner | null;
  counts: TestCounts;
  files: TestFile[];
  failures: TestFailure[];
  /** Failures that were left out here; they are in the raw output. */
  moreFailures: number;
  /** Ends of what was printed. */
  stdout: string;
  stderr: string;
  /** Of the raw output, which stays in the extension. */
  logId: string | null;
  parser: {
    id: "json" | "jest-text" | "vitest-text" | "none";
    version: 1;
    /** partial: something is missing or did not fit. none: only the process is known. */
    completeness: "complete" | "partial" | "none";
  };
  /** What does not fit together, or what is not known. */
  notes: string[];
}

export interface TestRun {
  command: string;
  cwd: string;
  runner?: TestRunner;
  stdout: string;
  stderr: string;
  /** Something of the output was not kept. */
  truncated?: boolean;
  exitCode: number | null;
  signal?: string | null;
  startedAt: number;
  finishedAt: number;
  timedOut?: boolean;
  cancelled?: boolean;
  /** The process could not be started. */
  startError?: string;
  logId?: string;
}

const MAX = {
  failures: 20,
  files: 100,
  tests: 300,
  message: 1500,
  stack: 1500,
  excerpt: 1500,
};
const NONE: TestCounts = {
  total: null,
  passed: null,
  failed: null,
  skipped: null,
};
const CODE_FILE = String.raw`\S+\.[cm]?[jt]sx?`;

const cut = (s: string, max: number) =>
  s.length > max ? `${s.slice(0, max).trimEnd()}\n…` : s;
const tail = (s: string, max: number) => {
  const text = s.trimEnd();
  if (text.length <= max) return text;
  const end = text.slice(-max);
  return `…\n${end.slice(end.indexOf("\n") + 1)}`;
};
const dedent = (lines: string[]) => {
  const by = Math.min(
    ...lines.filter((l) => l.trim()).map((l) => /^ */.exec(l)![0].length),
  );
  return lines.map((l) => l.slice(Number.isFinite(by) ? by : 0));
};
const text = (lines: string[]) =>
  dedent(lines)
    .map((l) => l.trimEnd())
    .join("\n")
    .replace(/^\n+|\n+$/g, "")
    .replace(/\n{3,}/g, "\n\n");

/** `1 failed, 2 skipped, 3 passed, 6 total` and `1 failed | 3 passed | 2 skipped (6)`. */
function countsOf(line: string): TestCounts {
  const n = (word: string) =>
    [...line.matchAll(new RegExp(`(\\d+) ${word}\\b`, "g"))].reduce(
      (sum, m) => sum + Number(m[1]),
      0,
    );
  const total = /(\d+) total/.exec(line) ?? /\((\d+)\)\s*$/.exec(line);
  if (!total)
    return /no tests/.test(line)
      ? { total: 0, passed: 0, failed: 0, skipped: 0 }
      : NONE;
  // a runner names only what there is, so with a total the rest is zero
  return {
    total: Number(total[1]),
    passed: n("passed"),
    failed: n("failed"),
    skipped: n("skipped") + n("todo") + n("pending"),
  };
}

const LINE = /^(.*?):(\d+)(?::(\d+))?$/;
function locationOf(where: string, cwd: string): TestLocation | null {
  const m = LINE.exec(where.replace(/^file:\/\//, "").trim());
  if (!m || /node_modules|^node:|\/dist\/|^internal\//.test(m[1])) return null;
  const root = `${cwd.replace(/[\\/]+$/, "")}/`;
  const file = m[1].replace(/\\/g, "/");
  return {
    file: file.startsWith(root) ? file.slice(root.length) : file,
    line: Number(m[2]),
    ...(m[3] ? { column: Number(m[3]) } : {}),
  };
}

interface Parsed {
  id: TestResult["parser"]["id"];
  runner: TestRunner | null;
  counts: TestCounts;
  files: TestFile[];
  failures: TestFailure[];
  notes: string[];
}

/** Body of a failure in Jest's form: the message, the code around it, `at` lines. */
function jestBody(
  lines: string[],
  cwd: string,
): Pick<TestFailure, "message" | "stack" | "location"> {
  const body = dedent(lines);
  const at = body.findIndex((l) => /^\s+at\s/.test(l));
  const code = body.findIndex((l) => /^\s*>?\s*\d+ \|/.test(l));
  const end = [at, code]
    .filter((i) => i >= 0)
    .reduce((a, b) => Math.min(a, b), body.length);
  const stack = at < 0 ? [] : body.slice(at).filter((l) => /^\s+at\s/.test(l));
  const location =
    stack
      .map((l) =>
        locationOf(/\(([^()]+)\)\s*$/.exec(l)?.[1] ?? l.trim().slice(3), cwd),
      )
      .find(Boolean) ?? null;
  return {
    message: cut(text(body.slice(0, end)), MAX.message),
    stack: end < body.length ? cut(text(body.slice(end)), MAX.stack) : null,
    location,
  };
}

function parseJest(lines: string[], cwd: string): Parsed | undefined {
  const HEAD = new RegExp(
    String.raw`^(PASS|FAIL)\s+(?:\S.*\s)?(${CODE_FILE})(?:\s\([\d.]+ m?s\))?\s*$`,
  );
  const files = new Map<string, TestFile>();
  const failures = new Map<string, TestFailure>();
  let file: TestFile | undefined;
  let tree = false;
  let around: { indent: number; title: string }[] = [];
  let counts = NONE;
  let summed = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const head = HEAD.exec(l);
    if (head) {
      const path = head[2].replace(/\\/g, "/");
      file = files.get(path) ?? {
        file: path,
        status: head[1] === "PASS" ? "passed" : "failed",
        tests: [],
      };
      // named again in the summary of all failures: its tests are known
      tree = !files.has(path);
      files.set(path, file);
      around = [];
      continue;
    }
    // the two lines stand together; a test can print one that looks like either
    if (/^Test Suites:\s/.test(l) && /^Tests:\s/.test(lines[i + 1] ?? "")) {
      counts = countsOf(lines[i + 1]);
      summed = true;
      file = undefined;
      tree = false;
      continue;
    }
    const bullet = /^ {2}● (\S.*)$/.exec(l);
    if (bullet) {
      tree = false;
      let end = i + 1;
      while (
        end < lines.length &&
        !/^ {2}● \S/.test(lines[end]) &&
        !HEAD.test(lines[end]) &&
        !/^(Test Suites:|Summary of all failing tests)/.test(lines[end])
      )
        end++;
      const title = bullet[1].trim();
      if (title !== "Console" && file) {
        const suite = title === "Test suite failed to run";
        const parts = suite ? [] : title.split(" › ");
        const key = `${file.file} ${title}`;
        if (!failures.has(key))
          failures.set(key, {
            file: file.file,
            suites: parts.slice(0, -1),
            name: suite ? null : parts.at(-1)!,
            ...jestBody(lines.slice(i + 1, end), cwd),
          });
      }
      i = end - 1;
      continue;
    }
    if (!tree || !file) continue;
    const test =
      /^( {2,})([✓✕○✎√×]) (?:skipped |todo )?(.+?)(?: \([\d.]+ (?:ms|s|m)\))?$/.exec(
        l,
      );
    const indent = /^ */.exec(l)![0].length;
    if (test) {
      around = around.filter((a) => a.indent < indent);
      file.tests.push({
        name: [...around.map((a) => a.title), test[3]].join(" › "),
        status: /[✓√]/.test(test[2])
          ? "passed"
          : /[✕×]/.test(test[2])
            ? "failed"
            : "skipped",
      });
    } else if (indent >= 2 && l.trim()) {
      around = around.filter((a) => a.indent < indent);
      around.push({ indent, title: l.trim() });
    }
  }
  if (!summed && files.size === 0) return undefined;
  return {
    id: "jest-text",
    runner: "jest",
    counts,
    files: [...files.values()],
    failures: [...failures.values()],
    notes: lines
      .filter((l) => /^Jest: .*threshold.*not met/.test(l))
      .slice(0, 3),
  };
}

function parseVitest(lines: string[], cwd: string): Parsed | undefined {
  const FILE = new RegExp(
    String.raw`^ ([✓❯×↓✗]) (?:\|[^|]+\| |\S+ {2})?(${CODE_FILE}) \((.*?)\)(?: \d+m?s)?\s*$`,
  );
  const files: TestFile[] = [];
  const failures: TestFailure[] = [];
  let counts = NONE;
  let summed = false;
  let file: TestFile | undefined;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const f = FILE.exec(l);
    if (f) {
      file = {
        file: f[2].replace(/\\/g, "/"),
        status: /failed/.test(f[3])
          ? "failed"
          : f[1] === "↓"
            ? "skipped"
            : "passed",
        tests: [],
      };
      files.push(file);
      continue;
    }
    const test = /^ {3,}([✓×↓✗]) (.+?)(?: {1,2}\d+m?s)?$/.exec(l);
    if (test && file) {
      file.tests.push({
        name: test[2].split(" > ").join(" › "),
        status:
          test[1] === "✓" ? "passed" : test[1] === "↓" ? "skipped" : "failed",
      });
      continue;
    }
    if (/^\s+Test Files\s/.test(l) && /^\s+Tests\s/.test(lines[i + 1] ?? "")) {
      counts = countsOf(lines[i + 1]);
      summed = true;
      file = undefined;
      continue;
    }
    if (!/^ FAIL {2}\S/.test(l)) continue;
    // several tests that failed for the same reason stand above one message
    const heads: string[] = [];
    while (/^ FAIL {2}\S/.test(lines[i] ?? "")) heads.push(lines[i++].slice(7));
    let end = i;
    while (
      end < lines.length &&
      !/^⎯{5,}/.test(lines[end]) &&
      !/^ FAIL {2}\S/.test(lines[end])
    )
      end++;
    const body = lines.slice(i, end);
    const where = body.findIndex((x) => /^ ❯ /.test(x));
    const location =
      body
        .filter((x) => /^ ❯ /.test(x))
        .map((x) => locationOf(x.trim().split(/\s+/).at(-1)!, cwd))
        .find(Boolean) ?? null;
    for (const head of heads) {
      const suite = /^(.*?\S) \[ .+ \]$/.exec(head);
      const parts = (suite ? suite[1] : head)
        .replace(/^\|[^|]+\| /, "")
        .split(" > ");
      failures.push({
        file: parts[0],
        suites: suite ? [] : parts.slice(1, -1),
        name: suite || parts.length < 2 ? null : parts.at(-1)!,
        message: cut(
          text(where < 0 ? body : body.slice(0, where)),
          MAX.message,
        ),
        stack: where < 0 ? null : cut(text(body.slice(where)), MAX.stack),
        location,
      });
      if (suite && !files.some((x) => x.file === parts[0]))
        files.push({ file: parts[0], status: "failed", tests: [] });
    }
    i = end - 1;
  }
  if (!summed && files.length === 0) return undefined;
  const errors = lines.find((l) => /^\s+Errors\s+\d+ errors?\s*$/.test(l));
  return {
    id: "vitest-text",
    runner: "vitest",
    counts,
    files,
    failures,
    notes: errors
      ? [`Errors outside of the tests: ${/\d+/.exec(errors)![0]}`]
      : [],
  };
}

/** The report of `jest --json`; `vitest --reporter=json` writes the same. */
function parseJson(
  out: string,
  cwd: string,
): { parsed?: Parsed; damaged?: boolean } {
  const from = out.search(/\{\s*"num(?:Total|Failed)\w+":/);
  if (from < 0) return {};
  const to = out.lastIndexOf("}");
  let json: any;
  try {
    json = JSON.parse(out.slice(from, to + 1));
  } catch {
    return { damaged: true };
  }
  if (!Array.isArray(json?.testResults)) return { damaged: true };
  const num = (x: unknown) => (typeof x === "number" ? x : null);
  const files: TestFile[] = [];
  const failures: TestFailure[] = [];
  for (const f of json.testResults) {
    const file =
      locationOf(`${String(f?.name ?? "")}:1`, cwd)?.file ??
      String(f?.name ?? "");
    const tests: any[] = Array.isArray(f?.assertionResults)
      ? f.assertionResults
      : [];
    files.push({
      file,
      status:
        f?.status === "failed"
          ? "failed"
          : f?.status === "skipped"
            ? "skipped"
            : "passed",
      tests: tests.map((t) => ({
        name: [...(t.ancestorTitles ?? []), t.title]
          .filter(Boolean)
          .join(" › "),
        status:
          t.status === "passed"
            ? "passed"
            : t.status === "failed"
              ? "failed"
              : "skipped",
      })),
    });
    for (const t of tests.filter((x) => x.status === "failed"))
      failures.push({
        file,
        suites: (t.ancestorTitles ?? []).filter(Boolean),
        name: String(t.title ?? ""),
        ...jestBody(
          stripAnsi(String(t.failureMessages?.[0] ?? "")).split("\n"),
          cwd,
        ),
      });
    if (f?.status === "failed" && !tests.some((t) => t.status === "failed"))
      failures.push({
        file,
        suites: [],
        name: null,
        ...jestBody(stripAnsi(String(f.message ?? "")).split("\n"), cwd),
      });
  }
  const skipped = [num(json.numPendingTests), num(json.numTodoTests)];
  return {
    parsed: {
      id: "json",
      runner: null,
      counts: {
        total: num(json.numTotalTests),
        passed: num(json.numPassedTests),
        failed: num(json.numFailedTests),
        skipped: skipped.every((x) => x === null)
          ? null
          : skipped.reduce<number>((n, x) => n + (x ?? 0), 0),
      },
      files,
      failures,
      notes: [],
    },
  };
}

/** Services, modules and configuration that were not there: errors of the surroundings of a test. */
const SURROUNDINGS =
  /\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EADDRINUSE|EHOSTUNREACH)\b|Unable to connect to the database|Nest can't resolve dependencies|Nest could not find|password authentication failed|(?:database|role|relation) "[^"]+" does not exist|Cannot connect to the Docker daemon|Cannot find module|environment variables? .{0,40}(?:missing|required|not set)|(?:missing|required) environment variable/i;
const IN_HOOK =
  /\bfor a hook\b|\bat (?:before|after)(?:All|Each)\b|\bhook timed out\b/i;

const isCheck = (f: TestFailure) =>
  /\bexpect\(|\bAssertionError\b/.test(f.message);

/**
 * Whether what failed is what a test needs, not what it checks: a hook, the start of the
 * application, a service that does not run. The outcome stays "failed"; this only says where to look.
 */
function setupNote(
  failures: TestFailure[],
  lines: string[],
): string | undefined {
  if (failures.length === 0) return undefined;
  const line = (s: string) => {
    const l = s.split("\n").find((x) => SURROUNDINGS.test(x)) ?? s.trim();
    return cut(l.split("\n")[0].trim(), 240);
  };
  const same = (f: TestFailure) =>
    f.message.trim() !== "" &&
    failures.filter((x) => x.file === f.file && x.message === f.message)
      .length > 1;
  const setup = failures.filter(
    (f) =>
      IN_HOOK.test(`${f.message}\n${f.stack ?? ""}`) ||
      (!isCheck(f) &&
        (f.name === null || same(f) || SURROUNDINGS.test(f.message))),
  );
  if (setup.length > 0)
    return `${setup.length === failures.length ? "The set-up failed, not a check" : `${setup.length} of ${failures.length} failures are of the set-up, not of a check`} (a hook, the start of the application, or something it needs): ${line(setup[0].message)}`;
  // caught and only printed: the test then finds nothing to work with
  const printed = lines.find((l) => SURROUNDINGS.test(l));
  return printed
    ? `The output has an error of the set-up, which can be the reason: ${line(printed)}`
    : undefined;
}

const NO_TESTS =
  /^(?:No tests? (?:files? )?found|collected 0 items|no tests ran\b)|\bno tests to run\b/im;

export function testResultOf(run: TestRun): TestResult {
  const stdout = stripAnsi(run.stdout).replace(/\r\n?/g, "\n");
  const stderr = stripAnsi(run.stderr).replace(/\r\n?/g, "\n");
  // apart, as one can stand in the middle of the other in the order they came in
  const lines = [...stdout.split("\n"), ...stderr.split("\n")];
  const json = parseJson(stdout, run.cwd);
  const vitest = () => parseVitest(lines, run.cwd);
  const jest = () => parseJest(lines, run.cwd);
  const parsed =
    json.parsed ??
    (run.runner === "vitest" || lines.some((l) => /^ RUN {2}v\d/.test(l))
      ? (vitest() ?? jest())
      : (jest() ?? vitest()));
  const runner = run.runner ?? parsed?.runner ?? null;
  const counts = parsed?.counts ?? NONE;
  const failures = parsed?.failures ?? [];
  const notes = [...(parsed?.notes ?? [])];
  if (json.damaged) notes.push("The JSON report could not be read.");
  if (run.truncated)
    notes.push("The output was too long to keep; its middle is missing.");

  const none =
    counts.total === 0 && failures.length === 0
      ? true
      : counts.total === null && NO_TESTS.test(`${stdout}\n${stderr}`);
  let status: TestStatus;
  if (run.cancelled) status = "cancelled";
  else if (run.timedOut) status = "timed_out";
  else if (run.startError) {
    status = "unknown";
    notes.push(run.startError);
  } else if (none) status = "no_tests";
  else if (run.exitCode === 0) {
    if ((counts.failed ?? 0) > 0 || failures.length > 0) {
      status = "unknown";
      notes.push(
        "The runner reports failed tests, but the process ended with exit code 0.",
      );
    } else status = runner || counts.total !== null ? "passed" : "unknown";
  } else {
    status = "failed";
    if (
      counts.failed === 0 &&
      (counts.passed ?? 0) > 0 &&
      failures.length === 0
    )
      notes.push(
        `All tests that ran are reported as passed, but the process ended with ${run.signal ? `signal ${run.signal}` : `exit code ${run.exitCode}`}.`,
      );
  }

  const setup =
    status === "failed" || status === "timed_out"
      ? setupNote(failures, lines)
      : undefined;
  if (setup) notes.push(setup);

  const known = parsed && (counts.total !== null || parsed.files.length > 0);
  const failedTests = failures.filter((f) => f.name !== null).length;
  const complete =
    known &&
    !run.truncated &&
    !json.damaged &&
    counts.total !== null &&
    counts.failed === failedTests;
  let left = MAX.tests;
  return {
    version: 1,
    status,
    command: run.command,
    cwd: run.cwd,
    exitCode: run.exitCode,
    signal: run.signal ?? null,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    durationMs: run.finishedAt - run.startedAt,
    runner,
    counts,
    files: (parsed?.files ?? []).slice(0, MAX.files).map((f) => {
      const tests = f.tests.slice(0, Math.max(0, left));
      left -= tests.length;
      return { ...f, tests };
    }),
    failures: failures.slice(0, MAX.failures),
    moreFailures: Math.max(0, failures.length - MAX.failures),
    stdout: tail(stdout, MAX.excerpt),
    stderr: tail(stderr, MAX.excerpt),
    logId: run.logId ?? null,
    parser: {
      id: parsed?.id ?? "none",
      version: 1,
      completeness: complete ? "complete" : known ? "partial" : "none",
    },
    notes,
  };
}

/** A run that goes on: how it looks so far. */
export function runningTests(
  run: Pick<TestRun, "command" | "cwd" | "runner" | "startedAt"> & {
    stdout: string;
    stderr: string;
  },
): TestResult {
  return {
    version: 1,
    status: "running",
    command: run.command,
    cwd: run.cwd,
    exitCode: null,
    signal: null,
    startedAt: run.startedAt,
    finishedAt: null,
    durationMs: null,
    runner: run.runner ?? null,
    counts: NONE,
    files: [],
    failures: [],
    moreFailures: 0,
    stdout: tail(stripAnsi(run.stdout), 800),
    stderr: tail(stripAnsi(run.stderr), 800),
    logId: null,
    parser: { id: "none", version: 1, completeness: "none" },
    notes: [],
  };
}

/** `2 failed, 1 skipped, 39 passed, 42 total`; undefined when the runner did not say. */
export function countsLine(c: TestCounts): string | undefined {
  if (c.total === null) return undefined;
  return [
    c.failed ? `${c.failed} failed` : "",
    c.skipped ? `${c.skipped} skipped` : "",
    c.passed !== null ? `${c.passed} passed` : "",
    `${c.total} total`,
  ]
    .filter(Boolean)
    .join(", ");
}

/** One line for the record of the task. */
export function summaryOf(r: TestResult): string {
  const counts = countsLine(r.counts);
  const first = r.failures[0];
  return [
    counts
      ? `Tests: ${counts}`
      : {
          passed: "exit code 0, the runner's output gives no counts",
          failed: `exit code ${r.exitCode ?? r.signal}, the runner's output gives no counts`,
          timed_out: "timed out",
          cancelled: "cancelled",
          no_tests: "no tests were found",
          unknown: "the output does not say how it ended",
          running: "still running",
        }[r.status],
    r.status === "failed" && first
      ? `first failure: ${[...first.suites, first.name ?? `${first.file} could not be run`].join(" › ")}`
      : "",
  ]
    .filter(Boolean)
    .join("; ");
}

/** What the model gets: the outcome, the failures in short, no list of what passed. */
export function forModel(r: TestResult, maxFailures = 8): string {
  const status = {
    passed: "PASSED",
    failed: `FAILED (${r.exitCode !== null ? `exit ${r.exitCode}` : `signal ${r.signal}`})`,
    timed_out: "TIMED OUT",
    cancelled: "CANCELLED",
    no_tests: "NO TESTS FOUND",
    unknown: "OUTCOME UNCLEAR",
    running: "RUNNING",
  }[r.status];
  const counts = countsLine(r.counts);
  const brief = (s: string) =>
    s
      .split("\n")
      .filter((l) => l.trim())
      .slice(0, 24)
      .map((l) => `   ${l.slice(0, 240)}`)
      .join("\n");
  const shown = r.failures.slice(0, maxFailures);
  const more = r.failures.length - shown.length + r.moreFailures;
  return [
    `${r.command} → ${status}${r.durationMs !== null ? ` in ${(r.durationMs / 1000).toFixed(1)}s` : ""}`,
    counts ? `Tests: ${counts}` : "",
    ...r.notes.map((n) => `Note: ${n}`),
    ...shown.map((f, i) => {
      const before = shown.findIndex(
        (x) => x.file === f.file && x.message === f.message,
      );
      const at = f.location ? ` (${f.location.file}:${f.location.line})` : "";
      return `${i + 1}. ${[f.file, ...f.suites, f.name ?? "could not be run"].filter(Boolean).join(" › ")}${at}\n${before < i ? `   the same as ${before + 1}.` : brief(f.message)}`;
    }),
    more > 0 ? `… ${more} more failures in the log` : "",
    shown.length === 0 && r.status !== "passed" && (r.stderr || r.stdout)
      ? `Last output:\n${tail(r.stderr || r.stdout, 1200)}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}
