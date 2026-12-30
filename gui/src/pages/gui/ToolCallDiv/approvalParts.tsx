import { ExclamationTriangleIcon } from "@heroicons/react/24/outline";
import { ReactNode, useState } from "react";
import { CopyButton } from "../../../components/StyledMarkdownPreview/StepContainerPreToolbar/CopyButton";

/** The parts all approval cards are made of. */

export const MONO =
  "font-[family-name:var(--vscode-editor-font-family)] text-[0.92em]";
const LONG_TEXT = 400;
const LONG_LINES = 8;
const FIRST_FILES = 5;

export function More({
  open,
  onClick,
  children,
}: {
  open: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onClick}
      className="text-link focus-visible:outline-border-focus cursor-pointer rounded border-none bg-transparent p-0 text-left text-xs hover:underline"
    >
      {children}
    </button>
  );
}

/** Rows of facts. A name is only there with a value. */
export const Facts = ({ children }: { children: ReactNode }) => (
  <dl className="m-0 flex min-w-0 flex-col gap-0.5 empty:hidden">{children}</dl>
);
export function Row({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-wrap gap-x-2">
      <dt className="text-description w-[4.5rem] shrink-0 [overflow-wrap:anywhere]">
        {name}
      </dt>
      <dd className="m-0 min-w-[8rem] flex-1 [overflow-wrap:anywhere]">
        {children}
      </dd>
    </div>
  );
}

/** In a row its name says what it is: no box around it. */
export const Code = ({ children }: { children: string }) => (
  <code className={`!bg-transparent !p-0 ${MONO}`}>{children}</code>
);

export function Note({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-start gap-1.5">
      <ExclamationTriangleIcon
        className="text-warning mt-0.5 h-3 w-3 shrink-0"
        aria-label="Note"
      />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </div>
  );
}

/** What the action is about, as text: a command, or the arguments of an unknown tool. */
export function TextBlock({
  label,
  text,
  exact = text,
  masked = 0,
  testId,
  before,
  after,
}: {
  label: string;
  text: string;
  /** With the values that are hidden in `text`. */
  exact?: string;
  masked?: number;
  testId?: string;
  /** Around the text, in the same box: where a command runs, and what it starts. */
  before?: ReactNode;
  after?: ReactNode;
}) {
  const [reveal, setReveal] = useState(false);
  const [all, setAll] = useState(false);
  const shown = reveal ? exact : text;
  const long =
    shown.length > LONG_TEXT || shown.split("\n").length > LONG_LINES;
  const what = label.toLowerCase();
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <div className="border-command-border bg-editor flex min-w-0 flex-col gap-1 rounded border border-solid p-2">
        {before}
        <div className="flex min-w-0 items-start gap-1.5">
          {before && (
            <span
              aria-hidden
              className={`text-success select-none font-semibold ${MONO}`}
            >
              $
            </span>
          )}
          <pre
            aria-label={label}
            data-testid={testId}
            className={`text-foreground m-0 min-w-0 flex-1 whitespace-pre-wrap bg-transparent p-0 [overflow-wrap:anywhere] ${MONO} ${long && !all ? "max-h-24 overflow-hidden" : "max-h-[40vh] overflow-y-auto"}`}
          >
            {shown}
          </pre>
          <CopyButton text={exact} />
        </div>
        {after}
      </div>
      {(long || masked > 0) && (
        <div className="flex flex-wrap gap-x-3">
          {long && (
            <More open={all} onClick={() => setAll(!all)}>
              {all
                ? `Show less of the ${what}`
                : `Show the whole ${what} (${shown.length} characters)`}
            </More>
          )}
          {masked > 0 && exact !== text && (
            <More open={reveal} onClick={() => setReveal(!reveal)}>
              {reveal
                ? "Hide values again"
                : `${masked === 1 ? "1 value is" : `${masked} values are`} hidden (•••). Show`}
            </More>
          )}
        </div>
      )}
    </div>
  );
}

export const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

const LETTER: Record<string, string> = {
  new: "A",
  deleted: "D",
  renamed: "R",
};

export interface ListedFile {
  path: string;
  op?: string;
}
/**
 * Files with what happens to each, as Git lists them when `letters` is set. Those that are not just
 * changed come first.
 */
export function Files({
  files,
  letters,
}: {
  files: readonly ListedFile[];
  letters?: boolean;
}) {
  const [all, setAll] = useState(false);
  const sorted = [...files].sort((a, b) => Number(!!b.op) - Number(!!a.op));
  // a deleted or new file is never among the ones that are folded away
  const first = Math.max(FIRST_FILES, sorted.filter((f) => f.op).length);
  const shown = all ? sorted : sorted.slice(0, first);
  return (
    <div className="min-w-0">
      <ul
        className={`m-0 flex min-w-0 list-none flex-col gap-0.5 p-0 ${all ? "max-h-60 overflow-y-auto" : ""}`}
      >
        {shown.map((f) => (
          <li
            key={f.path}
            className="text-foreground min-w-0 [overflow-wrap:anywhere]"
          >
            {letters && (
              <span aria-hidden className={`text-description ${MONO}`}>
                {LETTER[f.op ?? ""] ?? "M"}{" "}
              </span>
            )}
            <Code>{f.path}</Code>
            {f.op && <span className="font-medium"> ({f.op})</span>}
          </li>
        ))}
      </ul>
      {files.length > first && (
        <More open={all} onClick={() => setAll(!all)}>
          {all
            ? "Show fewer files"
            : `Show ${files.length - first} more of ${files.length} files`}
        </More>
      )}
    </div>
  );
}
