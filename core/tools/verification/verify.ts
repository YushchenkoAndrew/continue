/** Pure helpers for on-demand verification: intent gate, command selection, output condensing. */

import { stripAnsi } from "../../util/ansi";
import { commandText } from "../approval/plan";
import type { TestRunner } from "./testResult";

export type VerifyKind = "typecheck" | "lint" | "build";

const TEST_WORDS =
  "tests?|specs?|test suite|unit tests?|jest|vitest|pytest|mocha|go test|cargo test";
const CHECK_WORDS =
  "build|compile|lint(?:er|ing)?|type-?check(?:ing)?|tsc|eslint|ruff|mypy|clippy|go vet|checks?";

const RUN_VERB = "(?:run|re-?run|execute|launch|kick off|start)";

/** True only when the user's own message asks for it. Used to gate run_tests/run_checks/find_tests. */
export function userRequestedVerification(
  userText: string,
  kind: "tests" | "checks" | "find-tests",
): boolean {
  const t = userText.toLowerCase();
  if (kind === "find-tests") return new RegExp(`\\b(${TEST_WORDS})\\b`).test(t);
  const words = kind === "tests" ? TEST_WORDS : CHECK_WORDS;
  const verbThenWord = new RegExp(
    `\\b${RUN_VERB}\\b[^.\\n]{0,60}\\b(?:${words})\\b`,
  );
  const wordThenVerb = new RegExp(
    `\\b(?:${words})\\b[^.\\n]{0,30}\\b(?:please|now|again)\\b|\\b(?:make sure|ensure|verify|check)\\b[^.\\n]{0,40}\\b(?:${words}|pass(?:es)?|work(?:s)?|compil(?:es|e)|builds?)\\b`,
  );
  // what fails can only be found out, and seen to be right again, by running it
  const failing = new RegExp(
    `\\bfail(?:s|ed|ing|ures?)?\\b[^.\\n]{0,60}\\b(?:${words})\\b|\\b(?:${words})\\b[^.\\n]{0,60}\\b(?:fail(?:s|ed|ing|ures?)?|is (?:red|broken|flaky)|are (?:red|broken|flaky))\\b`,
  );
  return (
    verbThenWord.test(t) ||
    wordThenVerb.test(t) ||
    failing.test(t) ||
    /\b(verify|validate)\b/.test(t)
  );
}

export const NOT_REQUESTED_MESSAGE =
  "Not run: the user has not asked to run tests/builds/linters. Do not run verification on your own. Finish the work, and offer to run the check in your reply.";

export interface Command {
  cmd: string;
  args: string[];
  /** The same as text, as it would be typed. */
  label: string;
  /** Which test runner it starts, if that is known. */
  runner?: TestRunner;
  /** What of the request is in the command: the files (or packages) and the filter for names. */
  targets?: string[];
  filter?: string;
  /** The script of package.json it goes through. */
  script?: string;
  /** What of the request is not in it, in words for the user. */
  leftOut?: string[];
}

const command = (
  cmd: string,
  args: string[],
  more: Omit<Command, "cmd" | "args" | "label"> = {},
): Command => ({
  cmd,
  args,
  label: commandText(cmd, args, process.platform === "win32"),
  ...more,
});

export interface ProjectFacts {
  pkg?: {
    name?: string;
    scripts?: Record<string, string>;
    deps: string[];
    /** The settings of Jest that are in package.json. */
    jest?: unknown;
  };
  lockfile?: "pnpm-lock.yaml" | "yarn.lock" | "bun.lockb" | "package-lock.json";
  has: Set<string>; // root file names present
  pythonDeps: string[];
  goModule?: boolean;
}

function nodeRunner(f: ProjectFacts): string {
  if (f.lockfile === "pnpm-lock.yaml") return "pnpm";
  if (f.lockfile === "yarn.lock") return "yarn";
  if (f.lockfile === "bun.lockb") return "bun";
  return "npm";
}

function scriptCmd(
  f: ProjectFacts,
  script: string,
  extra: string[] = [],
): Command {
  const runner = nodeRunner(f);
  const args =
    runner === "yarn"
      ? [script, ...extra]
      : ["run", script, ...(extra.length ? ["--", ...extra] : [])];
  return command(runner, args, { script });
}

function nodeTestRunner(f: ProjectFacts): "vitest" | "jest" | undefined {
  const text = `${f.pkg?.scripts?.test ?? ""} ${f.pkg?.deps.join(" ") ?? ""}`;
  if (/\bvitest\b/.test(text)) return "vitest";
  if (/\bjest\b/.test(text)) return "jest";
  return undefined;
}

/**
 * Projects with several kinds of tests have a script for each (`test:e2e`), with the settings that
 * kind needs. Files that are all of one kind are run with it; the bare runner would fail on them.
 */
function scriptForKind(
  f: ProjectFacts,
  files: string[],
  runner: string,
): string | undefined {
  const kinds = new Set(
    files.map((x) =>
      /(?:^|[/._-])(e2e|integration|unit)(?=[/._-])/i
        .exec(x.slice(x.lastIndexOf("/") + 1))?.[1]
        .toLowerCase(),
    ),
  );
  const [kind] = kinds;
  if (kinds.size !== 1 || !kind) return undefined;
  // the files are added at the end, so the runner has to be the last thing the script starts
  return [`test:${kind}`, `${kind}:test`, `test-${kind}`, kind].find((n) =>
    new RegExp(`\\b${runner}\\b`).test(
      f.pkg?.scripts?.[n]?.split(/&&|\|\||;/).at(-1) ?? "",
    ),
  );
}

export function testCommand(
  f: ProjectFacts,
  files: string[],
  name?: string,
): Command | undefined {
  const asked = { targets: files, ...(name ? { filter: name } : {}) };
  if (f.pkg) {
    const runner = nodeTestRunner(f);
    if (files.length || name) {
      const script = runner && scriptForKind(f, files, runner);
      const filter = name ? ["-t", name] : [];
      if (script)
        return {
          ...scriptCmd(f, script, [...files, ...filter]),
          runner,
          ...asked,
        };
      if (runner === "vitest")
        return command("npx", ["vitest", "run", ...files, ...filter], {
          runner,
          ...asked,
        });
      if (runner === "jest")
        return command("npx", ["jest", ...files, ...filter], {
          runner,
          ...asked,
        });
    }
    if (f.pkg.scripts?.test)
      return {
        ...scriptCmd(f, "test", files),
        // a script can start anything; only its own text tells
        runner: new RegExp(`\\b${runner}\\b`).test(f.pkg.scripts.test)
          ? runner
          : undefined,
        targets: files,
        ...(name
          ? {
              leftOut: [
                `The filter "${name}" is not used: it is not known how the test script takes one.`,
              ],
            }
          : {}),
      };
  }
  if (
    f.pythonDeps.includes("pytest") ||
    f.has.has("pytest.ini") ||
    f.has.has("tox.ini")
  ) {
    return command(
      "python",
      ["-m", "pytest", "-q", "-x", ...files, ...(name ? ["-k", name] : [])],
      { runner: "pytest", ...asked },
    );
  }
  if (f.goModule) {
    const pkgs = [
      ...new Set(
        files.map((x) =>
          x.includes("/") ? `./${x.slice(0, x.lastIndexOf("/"))}` : ".",
        ),
      ),
    ];
    return command(
      "go",
      [
        "test",
        ...(pkgs.length ? pkgs : ["./..."]),
        ...(name ? ["-run", name] : []),
      ],
      {
        runner: "go",
        ...asked,
        targets: pkgs,
        ...(pkgs.length
          ? {
              leftOut: [
                "go test runs whole packages, not only the files that were asked for.",
              ],
            }
          : {}),
      },
    );
  }
  if (f.has.has("Cargo.toml"))
    return command("cargo", ["test", ...(name ? [name] : [])], {
      runner: "cargo",
      ...asked,
      targets: [],
      ...(files.length
        ? {
            leftOut: [
              `cargo test takes no files: ${name ? "every test with this name" : "every test"} of the crate runs, not only ${files.join(", ")}.`,
            ],
          }
        : {}),
    });
  return undefined;
}

export function checkCommand(
  f: ProjectFacts,
  kind: VerifyKind,
  files: string[],
): Command | undefined {
  const scripts = f.pkg?.scripts ?? {};
  if (f.pkg) {
    if (kind === "lint") {
      if (
        files.length &&
        /eslint/.test(`${scripts.lint ?? ""} ${f.pkg.deps.join(" ")}`)
      ) {
        return command("npx", ["eslint", ...files], { targets: files });
      }
      const s = ["lint", "eslint"].find((n) => scripts[n]);
      if (s) return scriptCmd(f, s);
    }
    if (kind === "typecheck") {
      const s = ["typecheck", "type-check", "tsc", "check-types", "check"].find(
        (n) => scripts[n],
      );
      if (s) return scriptCmd(f, s);
      if (f.has.has("tsconfig.json"))
        return command("npx", ["tsc", "--noEmit"]);
    }
    if (kind === "build" && scripts.build) return scriptCmd(f, "build");
  }
  if (f.pythonDeps.length || f.has.has("pyproject.toml")) {
    if (
      kind === "lint" &&
      (f.pythonDeps.includes("ruff") || f.has.has("ruff.toml"))
    )
      return command("ruff", ["check", ...files], { targets: files });
    if (kind === "lint" && f.pythonDeps.includes("flake8"))
      return command("flake8", files, { targets: files });
    if (kind === "typecheck" && f.pythonDeps.includes("mypy"))
      return command("mypy", files.length ? files : ["."], { targets: files });
  }
  if (f.goModule) {
    if (kind === "build") return command("go", ["build", "./..."]);
    if (kind === "typecheck" || kind === "lint")
      return command("go", ["vet", "./..."]);
  }
  if (f.has.has("Cargo.toml")) {
    if (kind === "build") return command("cargo", ["build"]);
    if (kind === "typecheck") return command("cargo", ["check"]);
    if (kind === "lint") return command("cargo", ["clippy"]);
  }
  return undefined;
}

const MAX_TARGETS = 60;
/** Reject arguments that could be read as options or escape the workspace. */
export function sanitizeRelativePaths(paths: unknown): string[] {
  const list = Array.isArray(paths) ? paths : paths ? [paths] : [];
  // leaving some out would look like a run of all of them
  if (list.length > MAX_TARGETS)
    throw new Error(
      `${list.length} files are more than fit into one command (${MAX_TARGETS}). Name their folder, or leave out files.`,
    );
  return list.map((p) => {
    const s = String(p).trim().replace(/^\.\//, "");
    if (
      !s ||
      s.startsWith("-") ||
      s.startsWith("/") ||
      /^[a-zA-Z]:/.test(s) ||
      s.split(/[\\/]/).includes("..")
    ) {
      throw new Error(
        `Invalid path "${s}": use paths relative to the workspace root.`,
      );
    }
    return s;
  });
}

const LOCATION =
  /^(?:\s*[-●✕×>]\s*)?(?:(?:FAILED|ERROR|FAIL)\s+)?([^\s:()'"]+\.[A-Za-z]{1,5})(?:[:(](\d+)(?:[:,](\d+))?\)?)/;
const SUMMARY =
  /(Tests?:\s.*|Test Files\s.*|\d+\s+(?:passed|failed|errors?)\b.*|^ok\s+\S+|^FAIL\s+\S+|Found \d+ errors?.*|\d+ problems? \(.*\)|test result: .*|error: could not compile.*)/i;
const ERRORISH =
  /(error|fail|✕|×|FAILED|panic|exception|assert|expected|cannot find|not assignable|undefined)/i;

export interface Condensed {
  summary: string[];
  problems: string[];
}

export function condenseOutput(output: string, maxProblems = 12): Condensed {
  const lines = stripAnsi(output).split(/\r?\n/);
  const summary: string[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    // what counts stands at the beginning; a line can be a whole bundle
    const l = lines[i].slice(0, 2000);
    if (SUMMARY.test(l.trim()) && summary.length < 4)
      summary.push(l.trim().slice(0, 160));
    const m = l.match(LOCATION);
    if (m && ERRORISH.test(l + (lines[i + 1] ?? ""))) {
      const key = `${m[1]}:${m[2] ?? ""}:${l.trim().slice(0, 60)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const next = lines[i + 1]?.trim();
      const text =
        l.trim().slice(0, 200) +
        (next &&
        !LOCATION.test(next) &&
        next.length < 160 &&
        ERRORISH.test(next)
          ? ` | ${next}`
          : "");
      if (problems.length < maxProblems) problems.push(text);
    } else if (
      /^\s*(●|✕|×|FAIL(ED)?\b)/.test(l) &&
      l.trim().length > 6 &&
      problems.length < maxProblems
    ) {
      const key = l.trim().slice(0, 100);
      if (!seen.has(key)) {
        seen.add(key);
        problems.push(key);
      }
    }
  }
  return { summary, problems };
}
