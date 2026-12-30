import {
  CheckCircleIcon,
  ClockIcon,
  ExclamationTriangleIcon,
  MinusCircleIcon,
  QuestionMarkCircleIcon,
  StopCircleIcon,
  XCircleIcon,
} from "@heroicons/react/24/outline";
import { stripAnsi } from "core/util/ansi";
import type {
  TestFailure,
  TestFile,
  TestLocation,
  TestResult,
  TestRunner,
  TestStatus,
} from "core/tools/verification/testResult";
import {
  ComponentType,
  SVGProps,
  useContext,
  useEffect,
  useId,
  useState,
} from "react";
import Spinner from "../../../components/gui/Spinner";
import { IdeMessengerContext } from "../../../context/IdeMessenger";

type Icon = ComponentType<SVGProps<SVGSVGElement>>;

/** Icon and words for each outcome: colour is never the only difference. */
const STATUS: Record<
  Exclude<TestStatus, "running">,
  { title: string; Icon: Icon; color: string }
> = {
  passed: {
    title: "Tests passed",
    Icon: CheckCircleIcon,
    color: "text-success",
  },
  failed: { title: "Tests failed", Icon: XCircleIcon, color: "text-error" },
  cancelled: {
    title: "Test run stopped",
    Icon: StopCircleIcon,
    color: "text-description",
  },
  timed_out: {
    title: "Tests timed out",
    Icon: ClockIcon,
    color: "text-warning",
  },
  no_tests: {
    title: "No tests found",
    Icon: MinusCircleIcon,
    color: "text-warning",
  },
  unknown: {
    title: "Outcome unclear",
    Icon: QuestionMarkCircleIcon,
    color: "text-warning",
  },
};
const RUNNER: Record<TestRunner, string> = {
  jest: "Jest",
  vitest: "Vitest",
  pytest: "pytest",
  go: "go test",
  cargo: "cargo test",
};
const MARK = {
  passed: { sign: "✓", color: "text-success", label: "passed" },
  failed: { sign: "✕", color: "text-error", label: "failed" },
  skipped: { sign: "○", color: "text-description", label: "skipped" },
};
const MONO =
  "font-[family-name:var(--vscode-editor-font-family)] text-[0.92em]";
const BOX = `bg-chat-fill m-0 max-w-full overflow-auto whitespace-pre-wrap rounded p-2 [overflow-wrap:anywhere] ${MONO}`;
const FIRST_FAILURES = 3;
const FIRST_FILES = 8;
const MESSAGE_LINES = 12;

const seconds = (ms: number) =>
  ms < 60_000
    ? `${(ms / 1000).toFixed(1)}s`
    : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;

function LinkButton({
  onClick,
  children,
  expanded,
  controls,
}: {
  onClick: () => void;
  children: React.ReactNode;
  expanded?: boolean;
  controls?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-expanded={expanded}
      aria-controls={expanded ? controls : undefined}
      className="text-link focus-visible:outline-border-focus cursor-pointer rounded border-none bg-transparent p-0 text-left text-xs hover:underline"
    >
      {children}
    </button>
  );
}

function Mark({ of }: { of: keyof typeof MARK }) {
  const { sign, color, label } = MARK[of];
  return (
    <span className={`shrink-0 ${color}`} role="img" aria-label={label}>
      {sign}
    </span>
  );
}

/** Opens the file at the line. A place outside of the workspace is only named. */
function Location({ at }: { at: TestLocation }) {
  const { ide } = useContext(IdeMessengerContext);
  const label = `${at.file}:${at.line}`;
  if (/^(\/|[A-Za-z]:|\.\.\/)/.test(at.file))
    return <span className={`text-description ${MONO}`}>{label}</span>;
  const open = async () => {
    const [root] = await ide.getWorkspaceDirs();
    if (!root) return;
    const path = at.file.split("/").map(encodeURIComponent).join("/");
    await ide.showLines(
      `${root.replace(/\/$/, "")}/${path}`,
      at.line - 1,
      at.line - 1,
    );
  };
  return (
    <LinkButton onClick={() => void open()}>
      <span className={`[overflow-wrap:anywhere] ${MONO}`}>{label}</span>
    </LinkButton>
  );
}

function Failure({ failure: f }: { failure: TestFailure }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const lines = f.message.split("\n");
  const long = lines.length > MESSAGE_LINES;
  const more = !!f.stack || long;
  return (
    <li className="flex min-w-0 flex-col gap-1" data-testid="test-failure">
      <div className="flex min-w-0 gap-1.5">
        <Mark of="failed" />
        <div className="min-w-0 [overflow-wrap:anywhere]">
          {f.suites.length > 0 && (
            <span className="text-description">{f.suites.join(" › ")} › </span>
          )}
          <span className="text-foreground font-medium">
            {f.name ?? "The file could not be run"}
          </span>
        </div>
      </div>
      {f.message && (
        <pre className={BOX}>
          {open || !long
            ? f.message
            : `${lines.slice(0, MESSAGE_LINES).join("\n")}\n…`}
        </pre>
      )}
      <div className="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5">
        {f.location && <Location at={f.location} />}
        {more && (
          <LinkButton
            onClick={() => setOpen(!open)}
            expanded={open}
            controls={id}
          >
            {open
              ? "Show less"
              : f.stack
                ? "Show stack trace"
                : "Show whole message"}
          </LinkButton>
        )}
      </div>
      {open && f.stack && (
        <pre id={id} className={`${BOX} max-h-60`}>
          {f.stack}
        </pre>
      )}
    </li>
  );
}

function Failures({ result }: { result: TestResult }) {
  const [all, setAll] = useState(false);
  const shown = all
    ? result.failures
    : result.failures.slice(0, FIRST_FAILURES);
  const files = [...new Set(shown.map((f) => f.file))];
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {files.map((file) => (
        <div key={file ?? ""} className="flex min-w-0 flex-col gap-1">
          {file && (
            <div
              className={`text-description [overflow-wrap:anywhere] ${MONO}`}
            >
              {file}
            </div>
          )}
          <ul className="m-0 flex min-w-0 list-none flex-col gap-2 p-0">
            {shown
              .filter((f) => f.file === file)
              .map((f, i) => (
                <Failure key={i} failure={f} />
              ))}
          </ul>
        </div>
      ))}
      {result.failures.length > FIRST_FAILURES && (
        <LinkButton onClick={() => setAll(!all)} expanded={all}>
          {all
            ? "Show fewer failures"
            : `Show ${result.failures.length - FIRST_FAILURES} more failures`}
        </LinkButton>
      )}
      {result.moreFailures > 0 && (all || result.failures.length === 0) && (
        <div className="text-description">
          {result.moreFailures} more are in the raw output.
        </div>
      )}
    </div>
  );
}

function Files({ files, id }: { files: TestFile[]; id: string }) {
  const [all, setAll] = useState(false);
  return (
    <div id={id} className="flex min-w-0 flex-col gap-1">
      <ul className="m-0 flex max-h-60 min-w-0 list-none flex-col gap-1 overflow-y-auto p-0">
        {(all ? files : files.slice(0, FIRST_FILES)).map((f) => (
          <li key={f.file} className="min-w-0">
            <div className="flex min-w-0 gap-1.5">
              <Mark of={f.status} />
              <span className={`min-w-0 [overflow-wrap:anywhere] ${MONO}`}>
                {f.file}
              </span>
            </div>
            {f.tests.length > 0 && (
              <ul className="m-0 list-none pl-4">
                {f.tests.map((t, i) => (
                  <li key={i} className="flex min-w-0 gap-1.5">
                    <Mark of={t.status} />
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      {t.name}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
      {files.length > FIRST_FILES && (
        <LinkButton onClick={() => setAll(!all)} expanded={all}>
          {all
            ? "Show fewer files"
            : `Show ${files.length - FIRST_FILES} more files`}
        </LinkButton>
      )}
    </div>
  );
}

const RAW_SHOWN = 20_000;

/** The complete output stays in the extension and is fetched when somebody wants to see it. */
function RawOutput({ result, id }: { result: TestResult; id: string }) {
  const messenger = useContext(IdeMessengerContext);
  const [raw, setRaw] = useState<{ text?: string }>();
  const { logId } = result;
  useEffect(() => {
    let here = true;
    const got = (text?: string) => here && setRaw({ text });
    if (!logId) got();
    else
      void messenger
        .request("tests/rawOutput", { logId })
        .then((r) =>
          got(r.status === "success" ? (r.content ?? undefined) : undefined),
        );
    return () => {
      here = false;
    };
  }, [logId, messenger]);
  if (!raw)
    return (
      <div id={id} className="text-description">
        Loading…
      </div>
    );
  const full = raw.text;
  const text = stripAnsi(
    full ?? [result.stdout, result.stderr].filter(Boolean).join("\n"),
  );
  return (
    <div id={id} className="flex min-w-0 flex-col gap-1">
      {full === undefined && (
        <div className="text-description">
          {result.logId
            ? "The complete output is not kept any more; this is the end of it."
            : "The run was stopped; this is the end of what it had printed."}
        </div>
      )}
      <pre
        className={`${BOX} max-h-[40vh]`}
        tabIndex={0}
        aria-label="Raw output"
      >
        {text.length > RAW_SHOWN
          ? `… (${text.length - RAW_SHOWN} characters before this)\n${text.slice(-RAW_SHOWN)}`
          : text || "(no output)"}
      </pre>
      {full !== undefined && (
        <LinkButton
          onClick={() =>
            void messenger.ide.showVirtualFile(
              `Test output ${result.logId}`,
              text,
            )
          }
        >
          Open in editor
        </LinkButton>
      )}
    </div>
  );
}

/**
 * Result of a test run, below its tool call. Everything here comes from the process and from what
 * the test runner printed (core/tools/verification/testResult.ts); no model is asked for it.
 */
export function TestResultPanel({
  result,
  stopped,
}: {
  result: TestResult;
  /** The call was stopped or rejected: a run that was going on did not end. */
  stopped?: boolean;
}) {
  const [details, setDetails] = useState(false);
  const [raw, setRaw] = useState(false);
  const id = useId();

  if (result.status === "running" && !stopped) {
    const last = (result.stderr || result.stdout).trimEnd().split("\n");
    return (
      <section
        className="mt-1 flex min-w-0 flex-col gap-1 pl-5"
        aria-label="Tests are running"
        aria-busy
        data-testid="test-result"
        data-status="running"
      >
        <div
          className="text-foreground flex items-center gap-1.5"
          role="status"
        >
          <Spinner />
          <span className="font-medium">Tests are running</span>
        </div>
        <code className={`text-description [overflow-wrap:anywhere] ${MONO}`}>
          {result.command}
        </code>
        {last.some((l) => l.trim()) && (
          <pre className={`${BOX} max-h-28 opacity-80`}>
            {last.slice(-6).join("\n")}
          </pre>
        )}
      </section>
    );
  }

  const status =
    result.status === "running" || (stopped && result.status !== "passed")
      ? "cancelled"
      : result.status;
  const { title, Icon, color } = STATUS[status];
  const { counts, parser } = result;
  const numbers: [string, number | null][] = [
    ["passed", counts.passed],
    ["failed", counts.failed],
    ["skipped", counts.skipped],
  ];
  // ended by the user or the time limit: that it was killed, and has no result, goes without saying
  const cutShort = status === "cancelled" || status === "timed_out";
  const meta = [
    result.runner && RUNNER[result.runner],
    result.exitCode !== null
      ? `exit code ${result.exitCode}`
      : result.signal && !cutShort
        ? `signal ${result.signal}`
        : undefined,
  ].filter(Boolean);
  return (
    <section
      className="mt-1 flex min-w-0 flex-col gap-1 pl-5 text-xs"
      aria-label={`Test result: ${title}`}
      data-testid="test-result"
      data-status={status}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <Icon className={`h-4 w-4 shrink-0 ${color}`} aria-hidden />
        <span className={`font-semibold ${color}`} role="status">
          {title}
        </span>
        {result.durationMs !== null && (
          <span className="text-description ml-auto shrink-0 tabular-nums">
            {seconds(result.durationMs)}
          </span>
        )}
      </div>

      {counts.total !== null && (
        <div className="tabular-nums" data-testid="test-counts">
          {numbers
            .filter(([, n]) => n)
            .map(([word, n]) => (
              <span
                key={word}
                className={word === "failed" ? "text-error" : undefined}
              >
                {n} {word}
                <span className="text-description"> · </span>
              </span>
            ))}
          <span>{counts.total} total</span>
        </div>
      )}
      <div className="text-description">
        {meta.map((m) => `${m} · `)}
        <code className={`[overflow-wrap:anywhere] ${MONO}`}>
          {result.command}
        </code>
      </div>

      {[
        ...result.notes,
        ...(!cutShort && status !== "no_tests" && parser.completeness === "none"
          ? [
              "Test details unavailable: the output has no form that is known here.",
            ]
          : []),
        ...(!cutShort && parser.completeness === "partial"
          ? ["Not all details could be read from the output."]
          : []),
      ].map((n) => (
        <div key={n} className="flex min-w-0 items-start gap-1.5">
          <ExclamationTriangleIcon
            className="text-warning mt-0.5 h-3 w-3 shrink-0"
            aria-label="Note"
          />
          <span className="min-w-0 [overflow-wrap:anywhere]">{n}</span>
        </div>
      ))}

      {result.failures.length > 0 && <Failures result={result} />}

      {/* nothing to point at: the end of the output says the most */}
      {result.failures.length === 0 &&
        status !== "cancelled" &&
        status !== "passed" &&
        !!(result.stderr || result.stdout) && (
          <pre className={`${BOX} max-h-40`}>
            {(result.stderr || result.stdout).split("\n").slice(-12).join("\n")}
          </pre>
        )}

      <div className="flex flex-wrap gap-x-3">
        {result.files.length > 0 && (
          <LinkButton
            onClick={() => setDetails(!details)}
            expanded={details}
            controls={`${id}files`}
          >
            {details ? "Hide details" : "View details"}
          </LinkButton>
        )}
        <LinkButton
          onClick={() => setRaw(!raw)}
          expanded={raw}
          controls={`${id}raw`}
        >
          {raw ? "Hide raw output" : "Raw output"}
        </LinkButton>
      </div>
      {details && <Files files={result.files} id={`${id}files`} />}
      {raw && <RawOutput result={result} id={`${id}raw`} />}
    </section>
  );
}
