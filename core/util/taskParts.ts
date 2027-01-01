/**
 * Parts of a task: the separate tasks in a message of the user (see taskItems.ts), or the parts of work
 * that is too big for one plan. Each has its own aim, its own steps, its own evidence and a handoff that
 * the extension writes when it ends.
 *
 * One of them is under way at a time. Which one comes next is decided here, from what the user wrote,
 * from what depends on what, and from what has happened; a part that cannot go on steps aside with the
 * reason, and comes back when the reason is gone. A part is not done because the model says so but
 * because what it was for has happened: files were changed, tests were run and passed. No model is asked
 * for any of this.
 */
import {
  type Dependency,
  type ItemFile,
  type ItemKind,
  urgency,
} from "./taskItems";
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
  type LedgerStep,
  needOf,
  notOnDisk,
  outcomeOf,
  readyToImplement,
} from "./taskLedger";

export const MAX_PARTS = 40;
const MAX_TITLE = 160;

export type PartState =
  /** It can be begun, or waits for another one (see `waitsFor`). */
  | "open"
  | "active"
  | "done"
  /** Something is missing that the agent cannot get by itself. */
  | "blocked"
  /** Put off; it comes after everything else. */
  | "deferred"
  /** Tried, and not possible as things are. */
  | "failed"
  /** Left out because the user said so. */
  | "skipped";

export interface Blocker {
  at: number;
  why: string;
  /** What would let it go on. */
  needs?: string;
  /** A question to the user, who is asked when nothing else can be done. */
  questions?: { question: string; options?: string[]; multiple?: boolean }[];
  asked?: boolean;
}

export interface TaskPart {
  /** `R2` as the user wrote it, `P2` for one the model has named. */
  id: string;
  title: string;
  criteria: Criterion[];
  state: PartState;
  startedAt?: number;
  /** What was there when it began, to tell its own work from what was before. */
  began?: { findings: number; ref: number };
  steps: LedgerStep[] | { text: string; refs?: string[] }[];
  handoff?: Handoff;

  /** The words of the user. A part with a text is one of the tasks in a message. */
  text?: string;
  severity?: string;
  kind?: ItemKind;
  files?: ItemFile[];
  after?: Dependency[];
  /** Another one that settles this one, too: the same cause, the same change. */
  coveredBy?: string;
  /** What it was taken apart into. */
  into?: string[];
  blocker?: Blocker;
  /** Why it could not be done the times before. */
  tried?: string[];
  /** What the user has said about it since. */
  said?: string[];
  /** Cause and change, or the reason, in the words of the model. */
  note?: string;
  /** There was nothing to change. */
  nothing?: boolean;
  /** Its tests ran and passed after its last change; or why nothing shows that. */
  verified?: boolean;
  unverified?: string;
  /** The model was told once that nothing was run. */
  toldToRun?: boolean;
  /** Why its tests are not run: the user has said no. */
  noRun?: string;
  /** The extension has read what it begins with. */
  looked?: boolean;
  /** The work was taken up again after a break. */
  resumed?: { at: number; stage: string };
  /** Put off once already. */
  putOff?: boolean;
  /** It was to wait for one that waits for it. */
  circle?: string;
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

export const clip = (s: string, max: number) =>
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

/** The parts are tasks that the user has listed. */
export const itemized = (t: TaskLedger): boolean =>
  !!t.parts?.some((p) => p.text !== undefined);

export const partOf = (t: TaskLedger, id: unknown): TaskPart | undefined => {
  const same = (x: string) => x.replace(/^#/, "").trim().toLowerCase();
  const want = same(String(id ?? ""));
  return want ? t.parts?.find((p) => same(p.id) === want) : undefined;
};

/** It has ended, one way or the other. What is blocked, put off or failed can come back. */
export const ENDED = new Set<PartState>(["done", "skipped"]);
export const ASIDE = new Set<PartState>(["blocked", "deferred", "failed"]);

// ------------------------------------------------------------------ which one is next

/** What keeps a part waiting: those it needs that are not done. */
export function waitsFor(t: TaskLedger, p: TaskPart): TaskPart[] {
  const ids = [
    ...(p.after ?? []).filter((d) => d.sure).map((d) => d.id),
    ...(p.coveredBy ? [p.coveredBy] : []),
    ...(p.into ?? []),
  ];
  return (t.parts ?? []).filter(
    (x) => ids.includes(x.id) && x.state !== "done",
  );
}

/** A circle of parts that wait for each other, as the ids on the way. */
export function circleIn(parts: TaskPart[]): string[] | undefined {
  const byId = new Map(parts.map((p) => [p.id, p]));
  const done = new Set<string>();
  const walk = (id: string, way: string[]): string[] | undefined => {
    const at = way.indexOf(id);
    if (at >= 0) return [...way.slice(at), id];
    if (done.has(id)) return undefined;
    const p = byId.get(id);
    const next = [
      ...(p?.after ?? []).filter((d) => d.sure).map((d) => d.id),
      ...(p?.coveredBy ? [p.coveredBy] : []),
      ...(p?.into ?? []),
    ];
    for (const n of next) {
      const found = walk(n, [...way, id]);
      if (found) return found;
    }
    done.add(id);
    return undefined;
  };
  for (const p of parts) {
    const found = walk(p.id, []);
    if (found) return found;
  }
  return undefined;
}

/**
 * The next part that can be begun: what the user calls blocking before what is not, then one that
 * several others wait for, then as they are written. What was put off comes last.
 */
export function nextPart(t: TaskLedger): TaskPart | undefined {
  const parts = t.parts ?? [];
  const holds = (p: TaskPart) =>
    parts.filter(
      (x) =>
        !ENDED.has(x.state) && x.after?.some((d) => d.sure && d.id === p.id),
    ).length;
  const rank = (p: TaskPart) => [
    p.state === "deferred" ? 1 : 0,
    t.inOrder ? 0 : urgency(p.severity),
    t.inOrder || holds(p) < 2 ? 0 : -holds(p),
    parts.indexOf(p),
  ];
  return parts
    .filter(
      (p) =>
        (p.state === "open" || p.state === "deferred") &&
        !p.into?.length &&
        !p.coveredBy &&
        waitsFor(t, p).length === 0,
    )
    .map((p) => ({ p, r: rank(p) }))
    .sort((a, b) => {
      const i = a.r.findIndex((x, n) => x !== b.r[n]);
      return i < 0 ? 0 : a.r[i] - b.r[i];
    })[0]?.p;
}

/** The order in which they would be done if nothing gets in the way. */
export function plannedOrder(t: TaskLedger): string[] {
  const probe: TaskLedger = {
    ...t,
    parts: (t.parts ?? []).map((p) => ({ ...p })),
  };
  const out: string[] = [];
  const now = currentPart(probe);
  for (let p = now ?? nextPart(probe); p; p = nextPart(probe)) {
    out.push(p.id);
    p.state = "done";
  }
  return out;
}

/** Why the order is not the one of the message. */
export function whyThisOrder(
  t: TaskLedger,
  order: string[],
): string | undefined {
  const parts = t.parts ?? [];
  const listed = parts.map((p) => p.id).filter((id) => order.includes(id));
  if (listed.join() === order.join()) return undefined;
  const levels = new Set(parts.map((p) => urgency(p.severity)));
  return [
    ...(levels.size > 1 ? ["what is blocking comes first"] : []),
    ...(parts.some((p) => p.after?.some((d) => d.sure))
      ? ["what others need comes before them"]
      : []),
  ].join(", ");
}

// ------------------------------------------------------------------ what belongs to a part

type Stamped = { at: number; part?: string; also?: string[] };
/** Records from before they were marked with their part are told by the time. */
const isOf = (x: Stamped, p: TaskPart) =>
  x.part !== undefined
    ? x.part === p.id || !!x.also?.includes(p.id)
    : x.at >= (p.startedAt ?? 0);
export const own = <X extends Stamped>(list: X[], p: TaskPart) =>
  list.filter((x) => isOf(x, p));

/**
 * The record as if the part under way were all there is: what decides about the next step looks at
 * this, so that the work for one part proves nothing for another and uses up nothing of its limits.
 */
export function partView(t: TaskLedger, p = currentPart(t)): TaskLedger {
  if (!p) return t;
  return {
    ...t,
    request: p.text ?? p.title,
    deliverable: p.title,
    followUps: [],
    criteria: p.criteria,
    ops: own(t.ops, p),
    changes: own(t.changes, p),
    verifications: own(t.verifications, p),
    parts: undefined,
  };
}

const lastEdit = (t: TaskLedger, p: TaskPart) =>
  Math.max(0, ...appliedIn(t, p).map((c) => c.at));
/** Its runs since its last change, the latest of each. */
export function runsOf(t: TaskLedger, p: TaskPart): Verification[] {
  const since = lastEdit(t, p);
  const latest = new Map<string, Verification>();
  for (const v of own(t.verifications, p))
    if (v.at >= since && !v.stale) latest.set(v.label, v);
  return [...latest.values()];
}

export type PartStage =
  | "investigating"
  | "implementing"
  /** changed, and nothing has shown yet that it is right */
  | "verifying"
  /** its run did not pass */
  | "correcting"
  | "verified";

export function stageOfPart(t: TaskLedger, p: TaskPart): PartStage {
  if (appliedIn(t, p).length === 0)
    return readyToImplement(partView(t, p)) ? "implementing" : "investigating";
  const runs = runsOf(t, p);
  return runs.length === 0
    ? "verifying"
    : runs.some((v) => !v.passed)
      ? "correcting"
      : "verified";
}

const TEST_FILE = /[\w@./-]+\.\w+/g;
/** The test files a run was about; none when it was about all. */
export const filesOfRun = (label: string) =>
  (label.match(TEST_FILE) ?? []).filter(
    (f) => isTestFile(f) || f.includes("/"),
  );
/** Whether a run shows all that an earlier one has shown. */
export const covers = (later: string, earlier: string) => {
  if (later === earlier) return true;
  const there = filesOfRun(later);
  const wanted = filesOfRun(earlier);
  return (
    there.length === 0 ||
    (wanted.length > 0 && wanted.every((w) => there.includes(w)))
  );
};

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
  if (itemized(t)) return addParts(t, raw, now);
  const before = t.parts ?? [];
  const done = before.filter((p) => p.state === "done");
  const known = new Map(before.map((p) => [plain(p.title), p]));
  let n = Math.max(
    0,
    ...before.map((p) => Number(/\d+$/.exec(p.id)?.[0] ?? 0)),
  );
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

const ID_FIRST =
  /^\s*([A-Z][A-Za-z]{0,11}-?\d{1,4}[a-z]?|#\d{1,3})\s*[:.)–—-]?\s+(.+)$/;
/**
 * The model names more parts while there is a list of the user. Nothing of that list goes: `R2a` and
 * `R2b` are what R2 is taken apart into, everything else is new.
 */
function addParts(t: TaskLedger, raw: string[], now: number): void {
  const parts = t.parts!;
  for (const r of raw) {
    if (parts.length >= MAX_PARTS) break;
    const m = ID_FIRST.exec(String(r));
    if (m && partOf(t, m[1])) continue;
    const { title, criteria } = parsePart(m ? m[2] : String(r));
    if (title.length < 3 || parts.some((p) => plain(p.title) === plain(title)))
      continue;
    const whole =
      m && /[a-z]$/.test(m[1]) ? partOf(t, m[1].slice(0, -1)) : undefined;
    let n = 1;
    while (parts.some((p) => p.id === `P${n}`)) n++;
    const p: TaskPart = {
      id: m?.[1] ?? `P${n}`,
      title,
      criteria,
      state: "open",
      steps: [],
      ...(whole && {
        severity: whole.severity,
        kind: whole.kind,
        after: whole.after,
      }),
    };
    if (whole && !ENDED.has(whole.state)) {
      whole.into = [...(whole.into ?? []), p.id];
      if (whole.state === "active") pause(t, whole, "open");
      parts.splice(parts.indexOf(whole) + whole.into.length, 0, p);
      addEvent(
        t,
        "part",
        `${whole.id} is taken apart: ${p.id} ${clip(title, 80)}`,
        now,
      );
    } else {
      parts.push(p);
      addEvent(t, "part", `${p.id} is new: ${clip(title, 80)}`, now);
    }
  }
  begin(t, now);
}

/** Its steps go with it, and come back with it. */
export function pause(t: TaskLedger, p: TaskPart, state: PartState) {
  p.steps = t.steps;
  t.steps = [];
  t.blocker = undefined;
  p.state = state;
}

/** The next part begins, when none is under way. What another one has settled ends with it. */
export function begin(t: TaskLedger, now: number) {
  if (currentPart(t) || !t.parts) return;
  for (let more = true; more;) {
    more = false;
    for (const p of t.parts) {
      if (ENDED.has(p.state) || !(p.coveredBy || p.into?.length)) continue;
      if (waitsFor(t, p).length > 0) continue;
      const by = p.into?.length ? p.into.join(", ") : p.coveredBy!;
      const rest = t.parts.filter((x) => by.split(", ").includes(x.id));
      p.state = "done";
      p.verified = rest.every((x) => x.verified || x.nothing);
      if (!p.verified)
        p.unverified = rest.find((x) => x.unverified)?.unverified ?? "not run";
      p.note ??= `settled by ${by}`;
      p.handoff = writeHandoff(t, p, now);
      addEvent(t, "part", `${p.id} is settled by ${by}`, now);
      more = true;
    }
  }
  const next = nextPart(t);
  if (!next) return;
  next.state = "active";
  // one that comes back goes on with what it had
  t.steps = next.startedAt ? (next.steps as LedgerStep[]) : [];
  next.steps = [];
  next.startedAt ??= now;
  next.began ??= {
    findings: t.lastFinding,
    ref: t.lastRef,
  };
  if (itemized(t))
    addEvent(t, "part", `${next.id} begins: ${clip(next.title, 80)}`, now);
}

export const appliedIn = (t: TaskLedger, p: TaskPart): LedgerChange[] =>
  own(t.changes, p).filter((c) => c.state === "applied");

function met(t: TaskLedger, p: TaskPart, kind: CriterionKind): boolean {
  const runs = own(currentVerifications(t), p);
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
  const last = own(t.verifications, p).at(-1);
  if (last && !last.passed)
    return `${clip(last.label, 80)}: ${outcomeOf(last)}`;
  const missing = p.criteria.find((c) => !met(t, p, c.kind));
  return missing && `not shown yet: ${missing.text}`;
}

const FOUND = new Set<Finding["kind"]>(["decision", "convention"]);
/** What was found out in it. */
export const findingsOf = (t: TaskLedger, p: TaskPart): Finding[] =>
  t.findings.filter((f) =>
    f.part !== undefined
      ? f.part === p.id
      : Number(/\d+$/.exec(f.id ?? "")?.[0] ?? 0) > (p.began?.findings ?? 0),
  );

export function writeHandoff(t: TaskLedger, p: TaskPart, now: number): Handoff {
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
  for (const v of own(t.verifications, p)) last.set(v.label, v);
  const found = findingsOf(t, p);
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
    decided: found
      .filter((f) => FOUND.has(f.kind) || f.state === "confirmed")
      .slice(-6)
      .map((f) => f.text),
    failed: found
      .filter((f) => f.kind === "failed-approach" || f.state === "disproved")
      .slice(-4)
      .map((f) => f.text),
    open: t.findings.filter((f) => f.kind === "unknown").map((f) => f.text),
    refs: own(t.ops, p)
      .filter((o) => o.ref && o.status === "ok" && !o.stale)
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
  const ran = own(t.verifications, p);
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
  // one of the user's list has to be shown to be right, or the model has to say why it cannot be
  if (p.text !== undefined && stageOfPart(t, p) !== "verified")
    return undefined;
  return end(t, p, now);
}

export function end(
  t: TaskLedger,
  p: TaskPart,
  now: number,
): TaskPart | undefined {
  const handoff = writeHandoff(t, p, now);
  if (!p.nothing && handoffProblem(t, p, handoff)) return undefined;
  p.handoff = handoff;
  p.state = "done";
  p.blocker = undefined;
  p.verified = !p.nothing && stageOfPart(t, p) === "verified";
  if (p.verified) p.unverified = undefined;
  p.steps = t.steps
    .filter((s) => s.state === "completed")
    .map((s) => ({ text: clip(s.text, 120), refs: s.refs }));
  // the next part gets a plan of its own
  t.steps = [];
  t.blocker = undefined;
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
      !t.verifications.some(
        (v) =>
          v.at > c.at &&
          v.passed &&
          p.handoff!.checks.some((x) => covers(v.label, x.label)),
      ),
  );
  return again ? `${again.files[0]} was changed after its check` : undefined;
}

/** Parts that keep the task from being finished. */
export const openParts = (t: TaskLedger): string[] =>
  (t.parts ?? []).flatMap((p) => {
    const doubt = p.state === "done" ? partDoubt(t, p) : undefined;
    const part = p.text === undefined ? `part ${p.id}` : p.id;
    return !ENDED.has(p.state)
      ? [`${part}${ASIDE.has(p.state) ? ` (${p.state})` : ""}: ${p.title}`]
      : doubt
        ? [`${part} again: ${doubt}`]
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
