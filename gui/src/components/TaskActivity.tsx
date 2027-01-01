import { ChevronDownIcon, ChevronRightIcon } from "@heroicons/react/24/outline";
import {
  completion,
  currentVerifications,
  LedgerStatus,
  Stage,
  stageOf,
  TaskLedger,
  TaskSummary,
  notOnDisk,
} from "core/util/taskLedger";
import {
  currentPart,
  itemized,
  partDoubt,
  showHandoff,
} from "core/util/taskParts";
import { useContext, useEffect, useState, useSyncExternalStore } from "react";
import { IdeMessengerContext } from "../context/IdeMessenger";
import useCopy from "../hooks/useCopy";
import { useAppSelector } from "../redux/hooks";
import { selectActivityTitle } from "../util/activityTitle";
import { getRelativeTime } from "../util/relativeTime";
import {
  abandonTask,
  pickTask,
  taskReport,
  taskView,
  unfinishedTasksOf,
} from "../util/taskExecution";
import { listProgress, TaskList } from "./TaskList";

const STAGE: Record<Stage, string> = {
  inspect: "Investigating",
  decide: "Ready to implement",
  implement: "Implementing",
  verify: "Changed, not verified yet",
  report: "Done and verified",
  blocked: "Blocked",
};
const STATUS: Partial<Record<LedgerStatus, string>> = {
  completed: "Completed",
  interrupted: "Interrupted",
  failed: "Failed",
};

function headline(t: TaskLedger, looping: boolean): string {
  if (looping) return "Going in circles, redirected";
  if (!t.implementation)
    return (
      STATUS[t.status] ?? (t.status === "active" ? "Answering" : "Waiting")
    );
  const part = currentPart(t);
  return `${STATUS[t.status] ?? STAGE[stageOf(t)]}${part ? ` · part ${t.parts!.indexOf(part) + 1} of ${t.parts!.length}` : ""}`;
}

function Row({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-w-0 gap-2 py-0.5">
      <span className="text-description w-20 flex-shrink-0">{label}</span>
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">{children}</div>
    </div>
  );
}

function Details({ t, sessionId }: { t: TaskLedger; sessionId: string }) {
  const m = t.metrics;
  const { copied, copyText } = useCopy(() => taskReport(sessionId) ?? "");
  const changed = [
    ...new Set(
      t.changes.filter((c) => c.state === "applied").flatMap((c) => c.files),
    ),
  ];
  const { unsaved, gone } = notOnDisk(t);
  const known = t.findings.filter((f) => f.state !== "superseded");
  const verified = currentVerifications(t).at(-1);
  const { open } = completion(t);
  const loop = t.events.filter((e) => e.kind === "loop").at(-1);
  return (
    <div className="max-h-56 overflow-y-auto px-3 pb-2">
      <Row label="Task">{t.deliverable}</Row>
      {t.parts && !itemized(t) && (
        <Row label="Parts">
          {t.parts.map((p) => {
            const doubt = p.state === "done" ? partDoubt(t, p) : undefined;
            return (
              <div key={p.id} title={showHandoff(p, true)}>
                {doubt
                  ? "?"
                  : (({ done: "✓", active: "▸" } as Record<string, string>)[
                      p.state
                    ] ?? "·")}{" "}
                {p.title}
                {doubt && <span className="text-warning"> {doubt}</span>}
              </div>
            );
          })}
        </Row>
      )}
      {open.length > 0 && !itemized(t) && (
        <Row label="Open">{open.slice(0, 4).join("; ")}</Row>
      )}
      <Row label="Changed">
        {changed.join(", ") || "nothing yet"}
        {unsaved.length > 0 && (
          <div className="text-warning">not saved: {unsaved.join(", ")}</div>
        )}
        {gone.length > 0 && (
          <div className="text-warning">not on disk: {gone.join(", ")}</div>
        )}
      </Row>
      <Row label="Verified">
        {verified
          ? `${verified.passed ? "passed" : "failed"}: ${verified.summary}`
          : changed.length > 0
            ? "nothing was run since the last change"
            : "nothing to verify yet"}
      </Row>
      {known.length > 0 && (
        <Row label="Findings">
          {known.slice(-5).map((f) => (
            <div key={f.kind + f.text}>
              {f.state ?? (f.kind === "unknown" ? "open question" : f.kind)}:{" "}
              {f.text}
              {f.refs?.length ? ` (${f.refs.join(", ")})` : ""}
              {f.stale ? (
                <span className="text-warning"> check again: {f.stale}</span>
              ) : null}
            </div>
          ))}
        </Row>
      )}
      {t.ops.length > 0 && (
        <Row label="Last calls">
          {t.ops.slice(-5).map((o) => (
            <div key={o.key} className="truncate" title={o.summary}>
              {o.status === "failed" ? "✗ " : ""}
              {o.ref ? `${o.ref} ` : ""}
              {o.tool}: {o.summary}
              {o.stale ? ` (out of date: ${o.stale})` : ""}
              {o.asked > 1 ? ` (asked ${o.asked}×)` : ""}
            </div>
          ))}
        </Row>
      )}
      <Row label="Repeats">
        {m.reused} answered from known results, {m.prevented} refused
        {m.linesNotReread > 0
          ? `, ${m.linesNotReread} lines not read again`
          : ""}
      </Row>
      {m.requests > 0 && (
        <Row label="Context">
          {m.requests} requests, latest {m.lastTokens} tokens
          {m.condensed > 0 ? `, ${m.condensed} old results shortened` : ""}
          {m.compactions > 0 ? `, summarised ${m.compactions}×` : ""}
        </Row>
      )}
      {loop && (
        <Row label="Loops">
          {m.loops}, last: {loop.text}
        </Row>
      )}
      <Row label="Progress">
        last {getRelativeTime(t.lastProgressAt)} · {m.toolCalls} calls,{" "}
        {m.unique} different
      </Row>
      <button
        className="text-link mt-1 cursor-pointer border-none bg-transparent p-0 text-xs hover:underline"
        onClick={copyText}
      >
        {copied ? "Copied" : "Copy report"}
      </button>
    </div>
  );
}

/** One line on where the task stands and what the extension prevented; details when opened. */
export function TaskActivity() {
  const sessionId = useAppSelector((s) => s.session.id);
  const mode = useAppSelector((s) => s.session.mode);
  const [open, setOpen] = useState(false);
  useSyncExternalStore(taskView.subscribe, taskView.getVersion);
  const t = taskView.ledger(sessionId);
  if (mode === "chat" || !t) return null;
  if (itemized(t)) return <ListActivity t={t} sessionId={sessionId} />;
  if (t.metrics.toolCalls < 3) return null;

  const looping = taskView.looping(sessionId);
  const saved = t.metrics.reused + t.metrics.prevented;
  const title = headline(t, looping);
  return (
    <div
      className="border-chat-border rounded-chat mx-2 mb-1.5 min-w-0 border border-solid text-xs"
      data-testid="task-activity"
    >
      <button
        className="text-description flex w-full min-w-0 cursor-pointer items-center gap-1.5 border-none bg-transparent px-3 py-1 text-left"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        {open ? (
          <ChevronDownIcon className="h-3 w-3 flex-shrink-0" />
        ) : (
          <ChevronRightIcon className="h-3 w-3 flex-shrink-0" />
        )}
        <span className={`min-w-0 truncate ${looping ? "text-warning" : ""}`}>
          Task: {title}
        </span>
        {saved > 0 && (
          <span className="ml-auto flex-shrink-0">
            {saved} repeat{saved > 1 ? "s" : ""} avoided
          </span>
        )}
      </button>
      {open && <Details t={t} sessionId={sessionId} />}
    </div>
  );
}

/** Several tasks in one request: the list is what is shown, the numbers are behind "Details". */
function ListActivity({ t, sessionId }: { t: TaskLedger; sessionId: string }) {
  const [open, setOpen] = useState(true);
  const [details, setDetails] = useState(false);
  const { done, total, percent } = listProgress(t);
  const unverified = t.parts!.filter(
    (p) => p.state === "done" && !p.verified && !p.nothing,
  ).length;
  const now = currentPart(t);
  const looping = taskView.looping(sessionId);
  const activity = useAppSelector(selectActivityTitle);
  const state =
    t.status === "interrupted"
      ? "Interrupted"
      : now
        ? `Now ${now.id}`
        : done === total
          ? unverified > 0
            ? `Completed, ${unverified} not verified`
            : "Completed"
          : "Not all done";
  return (
    <div
      className="border-chat-border rounded-chat mx-2 mb-1.5 min-w-0 border border-solid text-xs"
      data-testid="task-activity"
    >
      <button
        className="text-description flex w-full min-w-0 cursor-pointer items-center gap-1.5 border-none bg-transparent px-3 py-1 text-left"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        {open ? (
          <ChevronDownIcon className="h-3 w-3 flex-shrink-0" />
        ) : (
          <ChevronRightIcon className="h-3 w-3 flex-shrink-0" />
        )}
        <span
          className="text-foreground min-w-0 truncate"
          title={t.deliverable}
        >
          {t.deliverable}
        </span>
        <span
          className={`ml-auto flex-shrink-0 ${looping ? "text-warning" : ""}`}
        >
          {looping ? "Going in circles, redirected" : state} · {done}/{total}{" "}
          completed · {percent}%
        </span>
      </button>
      {open && (
        <>
          <TaskList t={t} activity={activity} />
          <button
            className="text-link mb-1 ml-3 cursor-pointer border-none bg-transparent p-0 text-xs hover:underline"
            onClick={() => setDetails((v) => !v)}
            aria-expanded={details}
          >
            {details ? "Hide details" : "Details"}
          </button>
          {details && <Details t={t} sessionId={sessionId} />}
        </>
      )}
    </div>
  );
}

/** Unfinished tasks of the workspace, in an empty chat: pick one to go on with it here. */
export function UnfinishedTasks() {
  const ideMessenger = useContext(IdeMessengerContext);
  const sessionId = useAppSelector((s) => s.session.id);
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  useSyncExternalStore(taskView.subscribe, taskView.getVersion);
  const picked = taskView.picked(sessionId);

  useEffect(() => {
    let current = true;
    void unfinishedTasksOf(ideMessenger).then((list) => {
      if (current) setTasks(list);
    });
    return () => {
      current = false;
    };
  }, [ideMessenger, sessionId]);

  if (tasks.length === 0) return null;
  return (
    <div className="min-w-0 text-xs" data-testid="unfinished-tasks">
      <div className="text-description mb-1">Unfinished tasks</div>
      {tasks.slice(0, 4).map((t) => (
        <div key={t.id} className="flex min-w-0 items-center gap-2 py-0.5">
          <span className="min-w-0 flex-1 truncate" title={t.request}>
            {t.request}
          </span>
          <span className="text-description flex-shrink-0">
            {t.parts ? `${t.done}/${t.total} · ` : ""}
            {getRelativeTime(t.updatedAt)}
          </span>
          <button
            className="text-link flex-shrink-0 cursor-pointer border-none bg-transparent p-0 text-xs"
            onClick={() =>
              pickTask(sessionId, picked === t.id ? undefined : t.id)
            }
          >
            {picked === t.id ? "Selected ✓" : "Continue"}
          </button>
          <button
            className="text-description flex-shrink-0 cursor-pointer border-none bg-transparent p-0 text-xs"
            onClick={() => {
              setTasks((list) => list.filter((x) => x.id !== t.id));
              void abandonTask(ideMessenger, t.id);
            }}
          >
            Dismiss
          </button>
        </div>
      ))}
      {picked && (
        <div className="text-description mt-1">
          Your next message continues this task, for example "continue".
        </div>
      )}
    </div>
  );
}
