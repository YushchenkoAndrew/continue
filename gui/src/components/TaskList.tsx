import type { TaskLedger } from "core/util/taskLedger";
import {
  appliedIn,
  ASIDE,
  currentPart,
  type PartStage,
  partDoubt,
  runsOf,
  stageOfPart,
  type TaskPart,
  waitsFor,
} from "core/util/taskParts";
import { standingOf } from "core/util/taskPlan";
import { useState } from "react";

/** More tasks than this are shown around the one under way; the others fold. */
const SHOWN = 8;
const NEXT = 3;

const STAGE: Record<PartStage, string> = {
  investigating: "Investigating",
  implementing: "Implementing",
  verifying: "Changed, not tested yet",
  correcting: "Correcting: its tests fail",
  verified: "Tests pass, finishing",
};

type Look = "done" | "warning" | "active" | "stopped" | "quiet";
function lookOf(t: TaskLedger, p: TaskPart): { mark: string; look: Look } {
  if (p.state === "done")
    return partDoubt(t, p)
      ? { mark: "?", look: "warning" }
      : p.verified || p.nothing
        ? { mark: "✓", look: "done" }
        : { mark: "✓", look: "warning" };
  if (p.state === "active") return { mark: "→", look: "active" };
  if (p.state === "blocked") return { mark: "!", look: "warning" };
  if (p.state === "failed") return { mark: "✗", look: "stopped" };
  if (p.state === "skipped") return { mark: "–", look: "quiet" };
  return { mark: waitsFor(t, p).length > 0 ? "◷" : "○", look: "quiet" };
}
const COLOR: Record<Look, string> = {
  done: "text-success",
  warning: "text-warning",
  active: "text-foreground",
  stopped: "text-error",
  quiet: "text-description",
};

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** Next to the title: how it stands, with the reason where it does not go on. */
function standing(t: TaskLedger, p: TaskPart): string {
  if (p.state === "active")
    return t.changes.some((c) => c.state === "pending" && c.part === p.id)
      ? "Edit waits for you"
      : STAGE[stageOfPart(t, p)];
  if (p.state === "blocked" || p.state === "failed")
    return `${capital(p.state)}: ${p.blocker?.why ?? ""}`;
  return capital(standingOf(t, p));
}

function Line({ label, children }: { label: string; children: any }) {
  return (
    <div className="flex min-w-0 gap-2">
      <span className="text-description w-16 flex-shrink-0">{label}</span>
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">{children}</div>
    </div>
  );
}

function ItemDetails({ t, p }: { t: TaskLedger; p: TaskPart }) {
  const changed = p.handoff?.changed.length
    ? p.handoff.changed.map((c) =>
        c.added !== undefined
          ? `${c.file} (+${c.added} −${c.removed})`
          : c.file,
      )
    : [...new Set(appliedIn(t, p).flatMap((c) => c.files))];
  const runs =
    p.handoff?.checks.map((c) => ({
      passed: /pass/i.test(c.outcome),
      text: c.summary,
      label: c.label,
    })) ??
    runsOf(t, p).map((v) => ({
      passed: v.passed,
      text: v.summary,
      label: v.label,
    }));
  const after = (p.after ?? []).map((d) =>
    d.sure ? d.id : `${d.id} (only mentioned)`,
  );
  return (
    <div className="border-chat-border my-1 ml-5 flex flex-col gap-1 border-0 border-l border-solid pl-2">
      {p.text && (
        <div className="text-description max-h-28 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
          {p.text}
        </div>
      )}
      {after.length > 0 && <Line label="After">{after.join(", ")}</Line>}
      {p.said?.map((s, i) => (
        <Line key={i} label="You said">
          {s}
        </Line>
      ))}
      {p.blocker && (
        <Line label={capital(p.state)}>
          {p.blocker.why}
          {p.blocker.needs && <div>Needs: {p.blocker.needs}</div>}
        </Line>
      )}
      {p.note && <Line label="Result">{p.note}</Line>}
      {changed.length > 0 && (
        <Line label="Changed">
          {changed.map((c) => (
            <div key={c}>{c}</div>
          ))}
        </Line>
      )}
      {runs.length > 0 && (
        <Line label="Tests">
          {runs.map((r) => (
            <div key={r.label} title={r.label}>
              <span className={r.passed ? "text-success" : "text-error"}>
                {r.passed ? "✓" : "✗"}
              </span>{" "}
              {r.text}
            </div>
          ))}
        </Line>
      )}
      {p.unverified && (
        <Line label="Tests">
          <span className="text-warning">not verified: {p.unverified}</span>
        </Line>
      )}
    </div>
  );
}

function Item({ t, p }: { t: TaskLedger; p: TaskPart }) {
  const [open, setOpen] = useState(false);
  const { mark, look } = lookOf(t, p);
  const active = p.state === "active";
  const state = standing(t, p);
  return (
    <div data-testid={`task-${p.id}`} data-state={p.state}>
      <button
        className={`flex w-full min-w-0 cursor-pointer items-baseline gap-1.5 border-none bg-transparent p-0 py-0.5 text-left text-xs ${active ? "text-foreground font-semibold" : "text-description"}`}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={p.title}
      >
        <span className={`w-3.5 flex-shrink-0 text-center ${COLOR[look]}`}>
          {mark}
        </span>
        <span className="min-w-8 flex-shrink-0">{p.id}</span>
        <span className="min-w-0 flex-1 truncate">{p.title}</span>
        <span
          className={`max-w-[45%] flex-shrink-0 truncate font-normal ${look === "quiet" ? "" : COLOR[look]}`}
          title={state}
        >
          {state}
        </span>
      </button>
      {open && <ItemDetails t={t} p={p} />}
    </div>
  );
}

/** Tasks that are not shown on their own, in one line that opens. */
function Folded({
  t,
  parts,
  label,
}: {
  t: TaskLedger;
  parts: TaskPart[];
  label: string;
}) {
  const [open, setOpen] = useState(false);
  if (parts.length === 0) return null;
  if (open || parts.length === 1)
    return parts.map((p) => <Item key={p.id} t={t} p={p} />);
  return (
    <button
      className="text-link ml-5 cursor-pointer border-none bg-transparent p-0 py-0.5 text-xs hover:underline"
      onClick={() => setOpen(true)}
    >
      {parts.length} {label}
    </button>
  );
}

export const listProgress = (t: TaskLedger) => {
  const parts = (t.parts ?? []).filter((p) => p.state !== "skipped");
  const done = parts.filter((p) => p.state === "done").length;
  return {
    done,
    total: parts.length,
    percent: parts.length ? Math.round((done / parts.length) * 100) : 100,
  };
};

/** The tasks of a request: which is under way, which have ended and how, what waits and for what. */
export function TaskList({
  t,
  activity,
}: {
  t: TaskLedger;
  /** What is being done right now. */
  activity?: string;
}) {
  const parts = t.parts ?? [];
  const now = currentPart(t);
  const failing = now && runsOf(t, now).find((v) => !v.passed);
  const step = activity ?? t.steps.find((s) => s.state === "in_progress")?.text;
  const { percent } = listProgress(t);

  const rest = parts.filter((p) => p.state === "open");
  const fold = parts.length > SHOWN;
  const sound = parts.filter(
    (p) => p.state === "done" && (p.verified || p.nothing) && !partDoubt(t, p),
  );
  const between = parts.filter(
    (p) =>
      !sound.includes(p) &&
      (p.state === "active" || p.state === "done" || ASIDE.has(p.state)),
  );
  return (
    <div className="px-3 pb-1.5" data-testid="task-list">
      <div
        className="bg-border mb-1 h-0.5 w-full overflow-hidden rounded"
        role="progressbar"
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div className="bg-success h-full" style={{ width: `${percent}%` }} />
      </div>
      <div className="max-h-56 overflow-y-auto">
        {fold ? (
          <>
            <Folded t={t} parts={sound} label="done" />
            {between.map((p) => (
              <Item key={p.id} t={t} p={p} />
            ))}
            {rest.slice(0, NEXT).map((p) => (
              <Item key={p.id} t={t} p={p} />
            ))}
            <Folded t={t} parts={rest.slice(NEXT)} label="more to come" />
            <Folded
              t={t}
              parts={parts.filter((p) => p.state === "skipped")}
              label="left out"
            />
          </>
        ) : (
          parts.map((p) => <Item key={p.id} t={t} p={p} />)
        )}
      </div>
      {now && (failing || step) && (
        <div
          className={`mt-0.5 truncate ${failing ? "text-error" : "text-description"}`}
          title={failing ? failing.label : step}
        >
          {now.id}: {failing ? failing.summary : step}
        </div>
      )}
    </div>
  );
}
