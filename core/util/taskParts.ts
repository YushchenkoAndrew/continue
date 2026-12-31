/**
 * Parts of a task that is too big for one plan: each with its own aim, its own steps, and a handoff
 * that the extension writes when the part is done. A part is not done because the model says so but
 * because its steps are, and what it was for has happened: files were changed, tests were run and
 * passed. No model is asked for any of this.
 */
import type {
  Criterion,
  CriterionKind,
  Finding,
  LedgerChange,
  TaskLedger,
  Verification,
} from "./taskLedger";
import {
  addEvent,
  criterionKind,
  currentVerifications,
  isTestFile,
  needOf,
  notOnDisk,
  outcomeOf,
} from "./taskLedger";

export const MAX_PARTS = 12;
const MAX_TITLE = 160;

export interface TaskPart {
  /** `P2` */
  id: string;
  title: string;
  criteria: Criterion[];
  state: "open" | "active" | "done";
  startedAt?: number;
  /** What was there when it began, to tell its own work from what was before. */
  began?: { findings: number; ref: number };
  steps: { text: string; refs?: string[] }[];
  handoff?: Handoff;
}

/** What the next part has to know of this one. Written from what was executed. */
export interface Handoff {
  at: number;
  changed: { file: string; added?: number; removed?: number }[];
  checks: { label: string; outcome: string; summary: string; ref?: string }[];
  /** Decisions, conventions and confirmed findings that were recorded in it. */
  decided: string[];
  failed: string[];
  open: string[];
  /** Results that can be had back, `E4` to `E9`. */
  refs: string[];
}

const clip = (s: string, max: number) =>
  s.length > max ? `${s.slice(0, max - 1)}…` : s;
const plain = (s: string) => s.toLowerCase().replace(/\W+/g, " ").trim();

/** `Migrate package A :: done when its tests pass` */
function parsePart(raw: string): { title: string; criteria: Criterion[] } {
  const [title, ...rest] = raw.split(/\s*::\s*/);
  const criteria = rest
    .join("; ")
    .replace(/^done when:?\s*/i, "")
    .split(/\s*;\s*/)
    .filter((c) => c.length > 3)
    .slice(0, 4)
    .map((text) => ({ text: clip(text, 160), kind: criterionKind(text) }));
  return {
    title: clip(title.replace(/^(?:P|M)?\d+[.):]\s*/i, "").trim(), MAX_TITLE),
    criteria,
  };
}

export const currentPart = (t: TaskLedger): TaskPart | undefined =>
  t.parts?.find((p) => p.state === "active");

/**
 * Takes the parts over. Those that are done stay as they are, whatever the new list says; an open one
 * that is named again keeps its place, and one that is missing is dropped.
 */
export function setParts(t: TaskLedger, raw: string[], now: number): void {
  const wanted = raw
    .map((r) => parsePart(String(r)))
    .filter((p) => p.title.length > 2)
    .slice(0, MAX_PARTS);
  // one part is the task itself
  if (wanted.length < 2 && !t.parts) return;
  const before = t.parts ?? [];
  const done = before.filter((p) => p.state === "done");
  const known = new Map(before.map((p) => [plain(p.title), p]));
  let n = Math.max(0, ...before.map((p) => Number(p.id.slice(1))));
  const open = wanted.flatMap((w): TaskPart[] => {
    const old = known.get(plain(w.title));
    if (old?.state === "done") return [];
    return [
      old
        ? {
            ...old,
            criteria: w.criteria.length > 0 ? w.criteria : old.criteria,
          }
        : { id: `P${++n}`, ...w, state: "open", steps: [] },
    ];
  });
  const left = before.filter(
    (p) => p.state !== "done" && !open.some((o) => o.id === p.id),
  );
  for (const p of left)
    addEvent(t, "part", `${p.id} left out: ${clip(p.title, 80)}`, now);
  // its steps are not those of what comes in its place
  if (left.some((p) => p.state === "active")) t.steps = [];
  t.parts = [...done, ...open];
  // what was done before the parts were named belongs to the first
  begin(t, t.parts.every((p) => p.state === "open") ? t.createdAt : now);
}

/** The first open part begins, when none is under way. */
function begin(t: TaskLedger, now: number) {
  if (currentPart(t)) return;
  const next = t.parts?.find((p) => p.state === "open");
  if (!next) return;
  next.state = "active";
  next.startedAt = now;
  next.began = {
    findings: t.lastFinding,
    ref: t.lastRef,
  };
}

const since = <X extends { at: number }>(list: X[], p: TaskPart) =>
  list.filter((x) => x.at >= (p.startedAt ?? 0));
const appliedIn = (t: TaskLedger, p: TaskPart): LedgerChange[] =>
  since(t.changes, p).filter((c) => c.state === "applied");

function met(t: TaskLedger, p: TaskPart, kind: CriterionKind): boolean {
  const runs = since(currentVerifications(t), p);
  switch (kind) {
    case "tests-pass":
      return runs.some((v) => v.kind === "tests" && v.passed);
    case "tests-run":
      return runs.some((v) => v.kind === "tests");
    case "checks-pass":
      return runs.some((v) => v.kind === "checks" && v.passed);
    case "test-change":
      return appliedIn(t, p).some((c) => c.files.some(isTestFile));
    default:
      return needOf(p.title) === "lookup" || appliedIn(t, p).length > 0;
  }
}

/** Why a part is not done yet; undefined when it is. */
export function partProblem(t: TaskLedger, p: TaskPart): string | undefined {
  const steps = t.steps.filter((s) => s.state !== "superseded");
  if (steps.length === 0) return "it has no steps yet";
  const open = steps.find((s) => s.state !== "completed");
  if (open) return `"${clip(open.text, 80)}" is open`;
  const waits = t.changes.find((c) => c.state === "pending");
  if (waits) return `the edit of ${waits.files[0]} waits for the user`;
  const { unsaved, gone } = notOnDisk(t);
  if (unsaved.length + gone.length > 0)
    return `${[...unsaved, ...gone][0]} is not on the disk as it was changed`;
  if (needOf(p.title) === "edit" && appliedIn(t, p).length === 0)
    return "nothing was changed in it";
  // what was run last did not pass; a change after it does not make it pass
  const last = since(t.verifications, p).at(-1);
  if (last && !last.passed)
    return `${clip(last.label, 80)}: ${outcomeOf(last)}`;
  const missing = p.criteria.find((c) => !met(t, p, c.kind));
  return missing && `not shown yet: ${missing.text}`;
}

const FOUND = new Set<Finding["kind"]>(["decision", "convention"]);

function writeHandoff(t: TaskLedger, p: TaskPart, now: number): Handoff {
  const files = new Map<
    string,
    { added: number; removed: number; known: boolean }
  >();
  for (const c of appliedIn(t, p))
    for (const f of c.files) {
      const x = files.get(f) ?? { added: 0, removed: 0, known: false };
      if (c.found && c.files.length === 1) {
        x.added += c.found.added;
        x.removed += c.found.removed;
        x.known = true;
      }
      files.set(f, x);
    }
  const last = new Map<string, Verification>();
  for (const v of since(t.verifications, p)) last.set(v.label, v);
  const own = t.findings.filter(
    (f) => Number(/\d+$/.exec(f.id ?? "")?.[0] ?? 0) > (p.began?.findings ?? 0),
  );
  return {
    at: now,
    changed: [...files].map(([file, x]) => ({
      file,
      ...(x.known && { added: x.added, removed: x.removed }),
    })),
    checks: [...last.values()].slice(-5).map((v) => ({
      label: v.label,
      outcome: outcomeOf(v),
      summary: v.summary,
      ...(v.ref && { ref: v.ref }),
    })),
    decided: own
      .filter((f) => FOUND.has(f.kind) || f.state === "confirmed")
      .slice(-6)
      .map((f) => f.text),
    failed: own
      .filter((f) => f.kind === "failed-approach" || f.state === "disproved")
      .slice(-4)
      .map((f) => f.text),
    open: t.findings.filter((f) => f.kind === "unknown").map((f) => f.text),
    refs: t.ops
      .filter(
        (o) =>
          o.ref &&
          o.status === "ok" &&
          !o.stale &&
          Number(o.ref.slice(1)) > (p.began?.ref ?? 0),
      )
      .slice(-10)
      .map((o) => o.ref!),
  };
}

/** Whether a handoff holds everything that happened; what it is checked for before it is used. */
export function handoffProblem(
  t: TaskLedger,
  p: TaskPart,
  h: Handoff,
): string | undefined {
  const files = new Set(appliedIn(t, p).flatMap((c) => c.files));
  for (const f of files)
    if (!h.changed.some((c) => c.file === f)) return `${f} is missing`;
  if (needOf(p.title) === "edit" && h.changed.length === 0)
    return "no changed file is named";
  const ran = since(t.verifications, p);
  if (ran.length > 0 && h.checks.length === 0) return "the runs are missing";
  if (h.refs.some((r) => !t.ops.some((o) => o.ref === r)))
    return "a result it names is not there";
  return undefined;
}

/**
 * Ends the part under way if it is done, and begins the next one. Returns the part that has ended.
 * Called after everything that can have brought it to its end.
 */
export function advanceParts(t: TaskLedger, now: number): TaskPart | undefined {
  const p = currentPart(t);
  if (!p || partProblem(t, p)) return undefined;
  const handoff = writeHandoff(t, p, now);
  if (handoffProblem(t, p, handoff)) return undefined;
  p.handoff = handoff;
  p.state = "done";
  p.steps = t.steps
    .filter((s) => s.state === "completed")
    .map((s) => ({ text: clip(s.text, 120), refs: s.refs }));
  // the next part gets a plan of its own
  t.steps = [];
  addEvent(t, "part", `${p.id} ${clip(p.title, 80)}`, now);
  begin(t, now);
  return p;
}

/** Why a finished part has to be looked at again: its check failed later, or its files changed. */
export function partDoubt(t: TaskLedger, p: TaskPart): string | undefined {
  if (!p.handoff) return undefined;
  const at = p.handoff.at;
  for (const c of p.handoff.checks) {
    const later = t.verifications.filter((v) => v.label === c.label).at(-1);
    if (later && later.at > at && !later.passed)
      return `${clip(c.label, 60)} fails now`;
  }
  if (!p.handoff.checks.some((c) => /pass/i.test(c.outcome))) return undefined;
  const again = t.changes.find(
    (c) =>
      c.at > at &&
      c.state === "applied" &&
      c.files.some((f) => p.handoff!.changed.some((x) => x.file === f)) &&
      !t.verifications.some((v) => v.at > c.at && v.passed),
  );
  return again ? `${again.files[0]} was changed after its check` : undefined;
}

/** Parts that keep the task from being finished. */
export const openParts = (t: TaskLedger): string[] =>
  (t.parts ?? []).flatMap((p) => {
    const doubt = p.state === "done" ? partDoubt(t, p) : undefined;
    return p.state !== "done"
      ? [`part ${p.id}: ${p.title}`]
      : doubt
        ? [`part ${p.id} again: ${doubt}`]
        : [];
  });

export function showHandoff(p: TaskPart, long = false): string {
  const h = p.handoff;
  if (!h) return "";
  const some = (list: string[], n: number) =>
    `${list.slice(0, n).join(", ")}${list.length > n ? `, and ${list.length - n} more` : ""}`;
  return [
    h.changed.length > 0
      ? `changed ${some(
          h.changed.map((c) =>
            c.added !== undefined
              ? `${c.file} (+${c.added} -${c.removed})`
              : c.file,
          ),
          long ? 20 : 5,
        )}`
      : "changed nothing",
    ...h.checks
      .slice(long ? 0 : -1)
      .map((c) => `${c.label}: ${c.outcome}${c.ref ? ` [${c.ref}]` : ""}`),
    ...(h.decided.length > 0
      ? [
          `decided: ${h.decided
            .slice(long ? 0 : -3)
            .map((d) => clip(d, long ? 300 : 140))
            .join("; ")}`,
        ]
      : []),
    ...(long && h.failed.length > 0
      ? [`did not work: ${h.failed.join("; ")}`]
      : []),
    ...(long && h.open.length > 0 ? [`open: ${h.open.join("; ")}`] : []),
    ...(long && h.refs.length > 0 ? [`results: ${h.refs.join(", ")}`] : []),
  ].join("; ");
}

/** Why it is not taken for done though its steps are. */
export function partHint(t: TaskLedger, p: TaskPart): string {
  if (t.steps.length === 0)
    return " Send its steps with update_plan, then work on them.";
  if (t.steps.some((s) => s.state !== "completed" && s.state !== "superseded"))
    return "";
  const problem = partProblem(t, p);
  return problem
    ? ` Not done yet: ${problem}. If there is nothing to do in it, send parts without it.`
    : "";
}

/** The parts for the end of a request: what was done in a line each, what is to be done now. */
export function renderParts(t: TaskLedger): string[] {
  const parts = t.parts ?? [];
  if (parts.length === 0) return [];
  const done = parts.filter((p) => p.state === "done").length;
  return [
    `Parts of the task (${done} of ${parts.length} done; do only the one under way):`,
    ...parts.map((p) => {
      if (p.state === "done") {
        const doubt = partDoubt(t, p);
        return `- ${p.id} ${doubt ? `IN DOUBT, ${doubt}` : "done"}: ${clip(p.title, 90)}. ${clip(showHandoff(p), 420)}`;
      }
      const when =
        p.criteria.length > 0
          ? ` Done when: ${p.criteria.map((c) => c.text).join("; ")}.`
          : "";
      return p.state === "active"
        ? `- ${p.id} NOW: ${p.title}.${when}${partHint(t, p)}`
        : `- ${p.id} later: ${clip(p.title, 90)}`;
    }),
  ];
}
