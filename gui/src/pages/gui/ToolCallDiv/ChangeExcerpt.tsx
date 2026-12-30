import { ChevronRightIcon } from "@heroicons/react/24/outline";
import type { DiffHunk, FileChange } from "core/tools/approval/plan";
import { useState } from "react";
import { MONO, More, plural } from "./approvalParts";

/**
 * What an edit changes, as lines with their numbers: enough to decide the usual small edit without
 * leaving the chat. The whole diff is the editor's, and it is what the answer is bound to.
 */

const FIRST_LINES = 12;
/** Files are opened from the top until this many lines are on the card. */
const OPEN_LINES = 30;
const FIRST_FILES = 6;

const LOOK: Record<string, { row: string; sign: string; says: string }> = {
  "+": { row: "bg-green-600/20", sign: "text-success", says: "added" },
  "-": { row: "bg-red-600/20", sign: "text-error", says: "removed" },
  " ": { row: "", sign: "", says: "" },
};

interface NumberedLine {
  no?: number;
  sign: string;
  text: string;
}

function numbered(hunks: readonly DiffHunk[]): NumberedLine[] {
  return hunks.flatMap((h, i) => {
    let before = h.old;
    let after = h.new;
    const rows = h.lines.map((l) => {
      const sign = l[0];
      const no = sign === "-" ? before : after;
      if (sign !== "+") before++;
      if (sign !== "-") after++;
      return { no, sign, text: l.slice(1) };
    });
    return i ? [{ sign: "⋯", text: "" }, ...rows] : rows;
  });
}

/** Lines of code with their numbers. */
export function CodeLines({
  lines,
  label,
}: {
  lines: readonly NumberedLine[];
  label: string;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className={`max-h-[40vh] min-w-0 overflow-y-auto py-0.5 leading-snug ${MONO}`}
    >
      {lines.map((l, i) => {
        const look = LOOK[l.sign] ?? LOOK[" "];
        return (
          <div key={i} className={`flex min-w-0 ${look.row}`}>
            <span className="text-description-muted w-9 shrink-0 select-none pr-2 text-right tabular-nums">
              {l.no ?? "⋯"}
            </span>
            <span className={`w-3 shrink-0 select-none ${look.sign}`}>
              {look.says ? l.sign : ""}
            </span>
            {look.says && <span className="sr-only">{look.says}: </span>}
            <span className="text-foreground min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]">
              {l.text}
            </span>
          </div>
        );
      })}
    </div>
  );
}

const OP: Partial<Record<FileChange["op"], string>> = {
  create: "new",
  delete: "deleted",
  rename: "renamed",
};

function FileExcerpt({
  file,
  opened,
  now,
}: {
  file: FileChange;
  opened: boolean;
  /** Of several files that are decided one by one, the one whose turn it is. */
  now: boolean;
}) {
  const [open, setOpen] = useState(opened);
  const [all, setAll] = useState(false);
  const lines = numbered(file.hunks ?? []);
  // one line more is shown rather than a link that shows it
  const cut = !all && lines.length > FIRST_LINES + 1;
  const op = OP[file.op];
  const head = (
    <>
      <span className={`text-foreground min-w-0 flex-1 ${MONO}`}>
        <span className="[overflow-wrap:anywhere]">{file.path}</span>
        {op && <span className="font-semibold"> ({op})</span>}
      </span>
      {now && <span className="text-warning shrink-0">now</span>}
      {file.added !== undefined && file.removed !== undefined && (
        <span className={`shrink-0 tabular-nums ${MONO}`}>
          {(file.added > 0 || !file.removed) && (
            <span className="text-success">+{file.added}</span>
          )}{" "}
          {file.removed > 0 && (
            <span className="text-error">−{file.removed}</span>
          )}
        </span>
      )}
    </>
  );
  const bar = "flex min-w-0 items-start gap-1.5 px-1.5 py-1 text-xs";
  return (
    <li className="border-command-border bg-editor min-w-0 overflow-hidden rounded border border-solid">
      {lines.length ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className={`${bar} focus-visible:outline-border-focus w-full cursor-pointer border-none bg-transparent text-left hover:brightness-125`}
        >
          <ChevronRightIcon
            aria-hidden
            className={`text-description mt-0.5 h-3 w-3 shrink-0 transition-transform ${open ? "rotate-90" : ""}`}
          />
          {head}
        </button>
      ) : (
        <div className={bar}>{head}</div>
      )}
      {open && lines.length > 0 && (
        <div className="border-command-border min-w-0 border-0 border-t border-solid">
          <CodeLines
            label={`Change of ${file.path}`}
            lines={cut ? lines.slice(0, FIRST_LINES) : lines}
          />
          {(cut || !!file.left) && (
            <div className="text-description px-1.5 pb-1">
              {cut ? (
                <More open={false} onClick={() => setAll(true)}>
                  {`Show ${plural(lines.length - FIRST_LINES, "more line")}`}
                </More>
              ) : (
                `${plural(file.left!, "more changed line")} in the diff`
              )}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

/** All files of an edit. Those that are not just changed come first and are never folded away. */
export function ChangeExcerpt({
  changes,
  now,
}: {
  changes: readonly FileChange[];
  now?: string;
}) {
  const [all, setAll] = useState(false);
  const sorted = [...changes].sort(
    (a, b) => Number(b.op !== "modify") - Number(a.op !== "modify"),
  );
  const first = Math.max(
    FIRST_FILES,
    sorted.filter((c) => c.op !== "modify").length,
  );
  let used = 0;
  const files = sorted.map((file) => {
    const size = Math.min(
      FIRST_LINES,
      (file.hunks ?? []).reduce((n, h) => n + h.lines.length, 0),
    );
    used += size;
    return { file, opened: used - size === 0 || used <= OPEN_LINES };
  });
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <ul className="m-0 flex min-w-0 list-none flex-col gap-1 p-0">
        {(all ? files : files.slice(0, first)).map(({ file, opened }) => (
          <FileExcerpt
            key={file.uri}
            file={file}
            opened={opened}
            now={file.uri === now}
          />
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

/** The first lines of a file that does not exist yet. */
export const asNewFile = (
  path: string,
  uri: string,
  contents: string,
): FileChange => {
  const lines = contents.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const kept = lines.slice(0, 60).map((l) => `+${l.slice(0, 300)}`);
  return {
    path,
    uri,
    op: "create",
    added: lines.length,
    removed: 0,
    ...(kept.length ? { hunks: [{ old: 0, new: 1, lines: kept }] } : {}),
    ...(lines.length > kept.length ? { left: lines.length - kept.length } : {}),
  };
};
