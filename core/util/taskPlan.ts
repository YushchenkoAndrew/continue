/**
 * What can happen to the tasks of a list, and how it is told to the model and to the user. Which one is
 * under way and which comes next is decided in taskParts.ts; here are the events that change it:
 *
 *   takeItems     the list of a message becomes parts of the task
 *   settleItem    the model says how one has ended; it is compared with what was executed
 *   setAside      the extension takes one out of the way: it goes in circles, or has a question
 *   heard         the user has said something: an answer, more tasks, one that is not wanted any more
 *   wake          something that a blocked one rests on has changed
 */
import { redactSecretText, similarity } from "../tools/memory/memoryStore";
import {
  filesIn,
  itemsIn,
  leftOutIn,
  mentions,
  type RequestItem,
  type RequestItems,
} from "./taskItems";
import { ITEM_STATUS } from "./taskStatus";
import {
  addEvent,
  isImplementationRequest,
  isSpec,
  lastChangeAt,
  type LedgerOp,
  notOnDisk,
  outcomeOf,
  type TaskLedger,
} from "./taskLedger";
import {
  appliedIn,
  ASIDE,
  begin,
  circleIn,
  clip,
  covers,
  currentPart,
  end,
  ENDED,
  filesOfRun,
  itemized,
  MAX_PARTS,
  nextPart,
  own,
  partDoubt,
  partOf,
  pause,
  plannedOrder,
  runsOf,
  stageOfPart,
  type TaskPart,
  waitsFor,
  whyThisOrder,
  writeHandoff,
} from "./taskParts";

/** Of the words of the user for one task; a longer one is cut, and says so. */
const MAX_TEXT = 6000;
const said = (s: unknown, max = 400) =>
  clip(
    redactSecretText(String(s ?? ""))
      .replace(/\s+/g, " ")
      .trim(),
    max,
  );

const words = (text: string) =>
  text.length > MAX_TEXT
    ? `${text.slice(0, MAX_TEXT)}\n[… ${text.length - MAX_TEXT} characters more in the message of the user]`
    : text;

function partFrom(i: RequestItem): TaskPart {
  return {
    id: i.id,
    title: said(i.title, 200),
    criteria: i.kind === "question" ? [] : [CHANGED],
    state: "open",
    steps: [],
    text: words(redactSecretText(i.text)),
    severity: i.severity,
    kind: i.kind,
    files: i.files.slice(0, 12),
    after: i.after,
  };
}
const CHANGED = {
  text: "It is changed in the files",
  kind: "change" as const,
};

/** A circle of tasks that wait for each other is opened at the one that is written first. */
function openCircles(t: TaskLedger, now: number) {
  for (let n = 0; n < MAX_PARTS; n++) {
    const circle = circleIn(t.parts ?? []);
    if (!circle) return;
    const first = t.parts!.find((p) => circle.includes(p.id))!;
    const next = circle[circle.lastIndexOf(first.id) + 1] ?? circle[1];
    for (const d of first.after ?? []) if (d.id === next) d.sure = false;
    if (first.coveredBy === next) first.coveredBy = undefined;
    const way = [...circle.slice(circle.indexOf(first.id), -1)];
    way.push(...circle.slice(0, circle.indexOf(first.id)), first.id);
    first.circle = way.join(" → ");
    addEvent(
      t,
      "part",
      `${first.circle}: each waits for the next. ${first.id} is not held back`,
      now,
    );
  }
}

/** The tasks of a message are taken over, with the words of the user. */
export function takeItems(t: TaskLedger, list: RequestItems, now: number) {
  const parts = t.parts ?? [];
  const first = !itemized(t);
  const added: string[] = [];
  for (const i of list.items) {
    const known = parts.find((p) => p.id === i.id && p.text !== undefined);
    if (known && known.text === words(redactSecretText(i.text))) continue;
    if (known && similarity(known.title, i.title) >= 0.3) {
      known.said = [...(known.said ?? []), said(i.text, 1200)].slice(-4);
      if (known.state !== "active")
        reopen(t, known, "the user came back to it", now);
      continue;
    }
    if (parts.length >= MAX_PARTS) break;
    let { id } = i;
    for (let n = 2; parts.some((p) => p.id === id); n++) id = `${i.id}/${n}`;
    parts.push({ ...partFrom(i), id });
    added.push(id);
  }
  t.parts = parts;
  if (first) t.inOrder = list.inOrder || undefined;
  t.implementation = true;
  // what the whole is measured by are its tasks
  t.criteria = [];
  if (first) t.deliverable = titleOf(list, parts);
  openCircles(t, now);
  if (added.length > 0)
    addEvent(
      t,
      "part",
      first
        ? `${parts.length} tasks taken out of the message. Order: ${plannedOrder(t).join(" → ")}`
        : `new: ${added.join(", ")}`,
      now,
    );
  begin(t, now);
}

/** What the whole is called: what stands before the list, else what it is a list of. */
function titleOf(list: RequestItems, parts: TaskPart[]): string {
  const lead = said(
    list.intro.split("\n").find((l) => l.trim()),
    100,
  )
    .replace(/^#+\s*/, "")
    .replace(/[:.]$/, "");
  const what = parts.every((p) => p.kind === "finding") ? "findings" : "tasks";
  return lead.length > 8
    ? lead
    : `${parts.length} ${what} (${parts[0].id} to ${parts.at(-1)!.id})`;
}

/**
 * A list comes while something else is under way. That is not finished with it, so it becomes the first
 * of the tasks.
 */
export function takeItemsLater(
  t: TaskLedger,
  list: RequestItems,
  open: boolean,
  now: number,
) {
  if (open)
    t.parts = [
      {
        id: "P1",
        title: clip(t.deliverable, 160),
        criteria: t.criteria,
        state: "active",
        startedAt: t.createdAt,
        steps: [],
        text: words(t.request),
        kind: "feature",
        files: filesIn(t.request).slice(0, 12),
      },
      ...(t.parts ?? []).filter((p) => p.state === "done"),
    ];
  takeItems(t, list, now);
  t.deliverable = titleOf(list, t.parts!);
}

function reopen(t: TaskLedger, p: TaskPart, why: string, now: number) {
  if (p.blocker)
    p.tried = [...(p.tried ?? []), clip(p.blocker.why, 200)].slice(-4);
  p.blocker = undefined;
  p.state = "open";
  p.toldToRun = undefined;
  p.nothing = undefined;
  addEvent(t, "part", `${p.id} is open again: ${why}`, now);
}

// ------------------------------------------------------------------ how one ends

export interface ItemUpdate {
  id?: unknown;
  status?: unknown;
  note?: unknown;
  needs?: unknown;
  after?: unknown;
}
const STATUS: Record<string, string> = {
  done: "done",
  complete: "done",
  completed: "done",
  fixed: "done",
  verified: "done",
  not_needed: "not_needed",
  invalid: "not_needed",
  covered: "covered",
  duplicate: "covered",
  blocked: "blocked",
  failed: "failed",
  later: "later",
  deferred: "later",
  skipped: "later",
  open: "open",
  pending: "open",
  in_progress: "open",
  active: "open",
};

/** Test files that were changed for it, else none. */
const testsOf = (t: TaskLedger, p: TaskPart) => [
  ...new Set(appliedIn(t, p).flatMap((c) => c.files.filter(isSpec))),
];
const runTests = (files: string[]) =>
  files.length > 0
    ? `run_tests files=${JSON.stringify(files.slice(0, 5))}`
    : "run_tests with the test files that cover it (find_tests finds them)";

/** Why it does not count as done yet, from what was executed. */
function notDone(t: TaskLedger, p: TaskPart): string | undefined {
  const waits = t.changes.find((c) => c.state === "pending");
  if (waits) return `the edit of ${waits.files[0]} waits for the user`;
  const { unsaved, gone } = notOnDisk(t);
  const lost = [...unsaved, ...gone].find((f) =>
    appliedIn(t, p).some((c) => c.files.includes(f)),
  );
  if (lost) return `${lost} is not on the disk as it was changed`;
  if (p.kind === "question")
    return own(t.ops, p).some((o) => o.status === "ok")
      ? undefined
      : "nothing was looked up for it";
  const byCommand = own(t.ops, p).some(
    (o) =>
      o.status === "ok" && o.effect && !/^run_(tests|checks)$/.test(o.tool),
  );
  if (appliedIn(t, p).length === 0 && !byCommand)
    return `nothing was changed for it. If the code shows that there is nothing to change, that is status "not_needed" with the reason`;
  const failed = runsOf(t, p).find((v) => !v.passed);
  if (failed)
    return `${clip(failed.label, 100)}: ${outcomeOf(failed)}, ${failed.summary}. Correct that and run it again, or set it to "failed" with what is wrong`;
  return undefined;
}

/**
 * What the model says about one of the tasks. It counts when what was executed agrees; otherwise the
 * answer says what is missing. Nothing of the list can be dropped by the model.
 */
export function settleItem(
  t: TaskLedger,
  update: ItemUpdate,
  now: number,
  /** Tests may not be run: the user said so, or has refused it. */
  noTests?: string,
): { problem: string } | { text: string } {
  const active = currentPart(t);
  const p = update.id === undefined ? active : partOf(t, update.id);
  const ids = (t.parts ?? []).map((x) => x.id).join(", ");
  if (!t.parts?.length)
    return { problem: "There is no list of tasks. Use steps and set." };
  if (!p)
    return {
      problem:
        update.id === undefined
          ? `No task is under way. Say which one: ${ids}.`
          : `There is no task ${String(update.id)}. The tasks are ${ids}.`,
    };
  const status =
    STATUS[
      String(update.status ?? "")
        .toLowerCase()
        .replace(/[\s-]/g, "_")
    ];
  const note = said(update.note);
  const needs = said(update.needs, 300);
  if (!status && update.after === undefined)
    return { problem: `status is one of ${ITEM_STATUS.join(", ")}.` };

  if (Array.isArray(update.after)) {
    const before = p.after;
    const wanted = update.after.flatMap((x) => partOf(t, x) ?? []);
    if (wanted.length < update.after.length)
      return { problem: `after names tasks of the list: ${ids}.` };
    p.after = [
      ...(p.after ?? []).filter((d) => !wanted.some((w) => w.id === d.id)),
      ...wanted.map((w) => ({ id: w.id, sure: true })),
    ];
    const circle = circleIn(t.parts);
    if (circle) {
      p.after = before;
      return {
        problem: `That would be a circle: ${circle.join(" → ")}. Nothing was changed.`,
      };
    }
    addEvent(
      t,
      "part",
      `${p.id} waits for ${wanted.map((w) => w.id).join(", ")}`,
      now,
    );
    if (!status || status === "open") {
      if (p === active && waitsFor(t, p).length > 0) {
        pause(t, p, "open");
        begin(t, now);
      }
      return {
        text: `${p.id} comes after ${wanted.map((w) => w.id).join(", ")}.\n${whatNow(t)}`,
      };
    }
  }

  if (p !== active && !["open", "covered", "later"].includes(status))
    return {
      problem: `${p.id} is not under way${active ? `, ${active.id} is` : ""}. One at a time: ${
        active ? `finish ${active.id} first.` : `take it up with status "open".`
      }`,
    };

  switch (status) {
    case "done": {
      const problem = notDone(t, p);
      if (problem) return { problem: `${p.id} is not done: ${problem}.` };
      const shown =
        p.kind === "question" ||
        p.kind === "docs" ||
        stageOfPart(t, p) === "verified";
      if (!shown) {
        if (!noTests && !p.toldToRun) {
          p.toldToRun = true;
          return {
            problem: `${p.id} is changed, but nothing was run since. Now: ${runTests(testsOf(t, p))}; a test with the example from its text is part of it. If it cannot be tested, send the same again with the reason in note: it then counts as done but not verified.`,
          };
        }
        p.unverified = noTests ?? (note || "nothing was run");
      }
      p.note = note || p.note;
      if (p.kind === "question" || p.kind === "docs")
        p.nothing = appliedIn(t, p).length === 0;
      if (!end(t, p, now))
        return {
          problem: `${p.id} could not be closed: its record is not complete.`,
        };
      return ended(t, p);
    }
    case "not_needed": {
      if (!note)
        return {
          problem:
            "note: what in the code shows that there is nothing to change?",
        };
      if (!own(t.ops, p).some((o) => o.status === "ok"))
        return {
          problem: `Nothing was looked at for ${p.id} yet. Read the code it is about first.`,
        };
      if (appliedIn(t, p).length > 0)
        return {
          problem: `Files were changed for ${p.id}, so there was something to change. Set it to "done", or take the change back.`,
        };
      p.note = note;
      p.nothing = true;
      end(t, p, now);
      return ended(t, p);
    }
    case "covered": {
      const by = partOf(t, update.needs);
      if (!by || by === p)
        return {
          problem: `needs: the id of the task that settles ${p.id}, one of ${ids}.`,
        };
      p.coveredBy = by.id;
      if (circleIn(t.parts)) {
        p.coveredBy = undefined;
        return {
          problem: `${by.id} waits for ${p.id}, so it cannot settle it.`,
        };
      }
      p.note = note || `the same as ${by.id}`;
      addEvent(
        t,
        "part",
        `${p.id} is settled together with ${by.id}: ${p.note}`,
        now,
      );
      if (p === active) pause(t, p, "open");
      else if (ASIDE.has(p.state)) p.state = "open";
      begin(t, now);
      return {
        text: `${p.id} ends with ${by.id}; it stays on the list.\n${whatNow(t)}`,
      };
    }
    case "blocked":
    case "failed": {
      if (!note) return { problem: "note: what stops it?" };
      const other = partOf(t, update.needs);
      if (status === "blocked" && other && other !== p) {
        if (other.state === "done")
          return {
            problem: `${other.id} is done, so it does not stop ${p.id}.`,
          };
        return settleItem(t, { id: p.id, after: [other.id] }, now);
      }
      if (!needs)
        return {
          problem: `needs: what exactly has to happen before ${p.id} can go on? A file, a value, a decision of the user.`,
        };
      if (status === "blocked" && own(t.ops, p).length === 0)
        return {
          problem: `Nothing was looked at for ${p.id} yet. What is missing may be in the project: look first.`,
        };
      setAside(t, { why: note, needs }, now, status);
      return ended(t, p);
    }
    case "later": {
      if (!note) return { problem: "note: why later?" };
      if (p.putOff)
        return {
          problem: `${p.id} was put off once already. Do it now, or say what blocks it.`,
        };
      p.putOff = true;
      p.note = note;
      if (p === active) pause(t, p, "deferred");
      else p.state = "deferred";
      addEvent(t, "part", `${p.id} is put off: ${note}`, now);
      begin(t, now);
      return ended(t, p);
    }
    default: {
      if (p === active) return { text: `${p.id} is under way.` };
      if (p.state === "open")
        return { text: `${p.id} is on the list; ${whatNow(t)}` };
      if (p.state === "skipped")
        return { problem: `The user has left out ${p.id}.` };
      if (!note)
        return { problem: `note: what is new since ${p.id} was ${p.state}?` };
      if (p.blocker && !newSince(t, p.blocker.at))
        return {
          problem: `Nothing has changed since ${p.id} was ${p.state}: ${p.blocker.why}. It is taken up again when ${p.blocker.needs ?? "that is settled"}.`,
        };
      reopen(t, p, note, now);
      begin(t, now);
      return { text: `${p.id} is open again.\n${whatNow(t)}` };
    }
  }
}

const newSince = (t: TaskLedger, at: number) =>
  t.changes.some((c) => c.at > at) ||
  (t.parts ?? []).some((p) => (p.handoff?.at ?? 0) > at);

/** The part under way steps aside; the next one that can be done begins. */
export function setAside(
  t: TaskLedger,
  about: { why: string; needs?: string } & Pick<
    NonNullable<TaskPart["blocker"]>,
    "questions"
  >,
  now: number,
  state: "blocked" | "failed" = "blocked",
): TaskPart | undefined {
  const p = currentPart(t);
  if (!p) return undefined;
  p.blocker = { at: now, ...about, why: said(about.why) };
  // what was changed for it is known, whether it stays or not
  p.handoff = appliedIn(t, p).length > 0 ? writeHandoff(t, p, now) : undefined;
  pause(t, p, state);
  addEvent(t, "blocked", `${p.id} ${state}: ${p.blocker.why}`, now);
  begin(t, now);
  return p;
}

// ------------------------------------------------------------------ what comes from outside

const STILL =
  /\b(?:still|again|not (?:fixed|right|correct|done|working)|wrong|broken|fails?|does(?:n't| not)|reopen|redo|instead)\b/i;
const ASKS =
  /^\s*(?:what|why|how|where|which|who|when|explain|describe|show|did|is|are|does|do you)\b/i;

/**
 * The user has said something while there is a list. More tasks are added, one they do not want is left
 * out, and what waited for them goes on with their words. A blocked one is not simply tried again:
 * something has to be new.
 */
export function heard(t: TaskLedger, text: string, now: number) {
  if (!itemized(t)) return;
  const parts = t.parts!;
  const more = itemsIn(text);
  const out = leftOutIn(
    text,
    parts.map((p) => p.id),
  );
  for (const id of out) {
    const p = partOf(t, id)!;
    if (ENDED.has(p.state)) continue;
    if (p.state === "active") pause(t, p, "skipped");
    p.state = "skipped";
    p.note = `the user: ${said(text, 160)}`;
    addEvent(t, "part", `${p.id} is left out, as the user said`, now);
  }
  if (more) takeItems(t, more, now);
  else {
    const named = parts.filter(
      (p) => p.state !== "skipped" && mentions(text, p.id),
    );
    const waiting = parts.filter((p) => ASIDE.has(p.state));
    const goesOn =
      named.length > 0
        ? named
        : // "skip R6" is no answer to the others
          out.length > 0 || ASKS.test(text)
          ? []
          : waiting;
    for (const p of goesOn) {
      if (p.state === "done" && !STILL.test(text)) continue;
      if (ASKS.test(text) && !STILL.test(text)) continue;
      p.said = [...(p.said ?? []), said(text, 600)].slice(-4);
      if (p.state !== "active" && p.state !== "open")
        reopen(t, p, "the user has answered", now);
    }
  }
  t.finalRun = undefined;
  begin(t, now);
}

/** The work goes on after a break: where the task under way stood, until something is done in it. */
export function resumed(t: TaskLedger, now: number) {
  const p = currentPart(t);
  if (p?.startedAt && itemized(t))
    p.resumed = { at: now, stage: stageOfPart(t, p) };
}

/** A file that a blocked one had looked at is not what it was, and it was not the agent. */
export function wake(t: TaskLedger, op: LedgerOp, now: number) {
  for (const p of t.parts ?? [])
    if (
      (p.state === "blocked" || p.state === "failed") &&
      !p.blocker?.questions &&
      own([op], p).length > 0
    ) {
      p.said = [
        ...(p.said ?? []),
        `[${op.target} was changed since it was ${p.state}]`,
      ].slice(-4);
      reopen(t, p, `${op.target} has changed`, now);
    }
  begin(t, now);
}

/** Questions of tasks that wait for the user, once nothing else can be done. */
export function questionsDue(t: TaskLedger) {
  if (!itemized(t) || currentPart(t)) return [];
  return t
    .parts!.filter(
      (p) => p.state === "blocked" && p.blocker?.questions && !p.blocker.asked,
    )
    .flatMap((p) => p.blocker!.questions!.map((q) => ({ id: p.id, ...q })));
}

/** The user has answered the questions of these tasks. */
export function answered(
  t: TaskLedger,
  answers: { id: string; text: string }[],
  now: number,
) {
  for (const a of answers) {
    const p = partOf(t, a.id);
    if (!p) continue;
    p.said = [...(p.said ?? []), said(a.text, 600)].slice(-4);
    if (p.state === "blocked") reopen(t, p, "the user has answered", now);
  }
  begin(t, now);
}

// ------------------------------------------------------------------ for the model and the user

const place = (p: TaskPart) =>
  p.files?.length
    ? ` (${p.files
        .slice(0, 3)
        .map((f) => `${f.path}${f.line ? `:${f.line}` : ""}`)
        .join(", ")})`
    : "";
const name = (p: TaskPart, max = 100) =>
  `${p.id}${p.severity ? ` [${p.severity}]` : ""} ${clip(p.title, max)}`;

/** In a word or two, how a task stands. */
export function standingOf(t: TaskLedger, p: TaskPart): string {
  const waits = waitsFor(t, p);
  switch (p.state) {
    case "done":
      return partDoubt(t, p)
        ? `in doubt: ${partDoubt(t, p)}`
        : p.coveredBy
          ? `settled with ${p.coveredBy}`
          : p.nothing
            ? p.kind === "question" || p.kind === "docs"
              ? "done"
              : "nothing to change"
            : p.verified
              ? "verified"
              : "done, not verified";
    case "active":
      return stageOfPart(t, p);
    case "open":
      return waits.length > 0
        ? `waits for ${waits.map((w) => (w.state === "open" || w.state === "active" ? w.id : `${w.id} (${w.state})`)).join(", ")}`
        : "queued";
    case "deferred":
      return "put off";
    default:
      return p.state;
  }
}

/** One line after something has happened to `p`, and what is under way now. */
function ended(t: TaskLedger, p: TaskPart): { text: string } {
  const run = p.handoff?.checks.at(-1);
  const how: Partial<Record<TaskPart["state"], string>> = {
    done: p.nothing
      ? `${standingOf(t, p)}${p.note ? `: ${p.note}` : ""}`
      : p.verified
        ? `done and verified${run ? ` (${run.summary})` : ""}`
        : `done, NOT verified: ${p.unverified ?? "nothing was run"}`,
    blocked: `blocked: ${p.blocker?.why}${p.blocker?.needs ? `. Needs: ${p.blocker.needs}` : ""}`,
    failed: `failed: ${p.blocker?.why}${p.blocker?.needs ? `. Before another try: ${p.blocker.needs}` : ""}`,
    deferred: `put off: ${p.note}`,
  };
  const waiting = (t.parts ?? []).filter((x) =>
    waitsFor(t, x).some((w) => w.id === p.id),
  );
  return {
    text: [
      `${p.id} ${how[p.state] ?? p.state}`,
      ...(ASIDE.has(p.state) && waiting.length > 0
        ? [`${waiting.map((w) => w.id).join(", ")} waits for it.`]
        : []),
      whatNow(t),
    ].join("\n"),
  };
}

function whatNow(t: TaskLedger): string {
  const p = currentPart(t);
  const left = (t.parts ?? []).filter((x) => !ENDED.has(x.state));
  return p
    ? `Now ${name(p)}`
    : left.length === 0
      ? "All tasks have ended."
      : `Nothing else can be done: ${left.map((x) => `${x.id} ${standingOf(t, x)}`).join(", ")}.`;
}

/** Shown once, when the list was taken over. */
export function planCreated(t: TaskLedger): string {
  const parts = t.parts ?? [];
  const order = plannedOrder(t);
  const why = whyThisOrder(t, order);
  const later = parts.filter((p) => !order.includes(p.id));
  return [
    `Plan: ${parts.length} tasks, one at a time`,
    ...parts.map((p) => {
      // what the title says already is not said again
      const others = (sure: boolean) =>
        (p.after ?? [])
          .filter((d) => d.sure === sure && !mentions(p.title, d.id))
          .map((d) => d.id)
          .join(", ");
      return `- ${name(p)}${others(true) && `, after ${others(true)}`}${others(false) && `, mentions ${others(false)}`}`;
    }),
    `Order: ${order.join(" → ")}${why ? ` (${why})` : ""}`,
    ...(later.length > 0
      ? [`Cannot be reached: ${later.map((p) => p.id).join(", ")}`]
      : []),
    ...parts
      .filter((p) => p.circle)
      .map((p) => `Waits in a circle: ${p.circle}. ${p.id} goes first.`),
  ].join("\n");
}

const STILL_TO_COME = 6;
/** Of the list, for the end of every request: what has ended in a line, what waits, what comes. */
export function renderPlan(t: TaskLedger): string[] {
  const parts = t.parts ?? [];
  const by = (state: TaskPart["state"]) =>
    parts.filter((p) => p.state === state);
  const done = by("done");
  const doubt = done.filter((p) => partDoubt(t, p));
  const queue = plannedOrder(t).filter(
    (id) => partOf(t, id)?.state !== "active",
  );
  const waiting = parts.filter(
    (p) => p.state === "open" && !queue.includes(p.id),
  );
  return [
    `Plan of the request (${done.length} of ${parts.length - by("skipped").length} done). One at a time: work only on the task under NOW.`,
    ...(done.length > 0
      ? [
          `- done: ${done.map((p) => (p.verified ? p.id : `${p.id} (${standingOf(t, p)})`)).join(", ")}`,
        ]
      : []),
    ...doubt.map((p) => `- ${p.id} IN DOUBT, ${partDoubt(t, p)}`),
    ...[...by("blocked"), ...by("failed")].map(
      (p) =>
        `- ${p.id} ${p.state}: ${clip(p.blocker?.why ?? "", 160)}${p.blocker?.needs ? `. Needs: ${clip(p.blocker.needs, 120)}` : ""}`,
    ),
    ...waiting.map(
      (p) => `- ${p.id} ${standingOf(t, p)}: ${clip(p.title, 80)}`,
    ),
    ...queue
      .slice(0, STILL_TO_COME)
      .map((id) => `- later: ${name(partOf(t, id)!, 80)}`),
    ...(queue.length > STILL_TO_COME
      ? [`- and after that ${queue.slice(STILL_TO_COME).join(", ")}`]
      : []),
    ...(by("skipped").length > 0
      ? [
          `- left out by the user: ${by("skipped")
            .map((p) => p.id)
            .join(", ")}`,
        ]
      : []),
  ];
}

const SHOWN_TEXT = 2400;
/** The task under way: the user's words, and what of the others matters for it. */
export function renderNow(t: TaskLedger, p: TaskPart): string[] {
  const text = p.text ?? "";
  const files = new Set([
    ...(p.files ?? []).map((f) => f.path),
    ...own(t.ops, p)
      .filter((o) => /^read_/.test(o.tool))
      .map((o) => o.target),
  ]);
  const near = (t.parts ?? []).filter(
    (x) =>
      x !== p &&
      x.handoff &&
      (p.after?.some((d) => d.id === x.id) ||
        x.handoff.changed.some((c) => files.has(c.file))),
  );
  const open = (p.after ?? [])
    .filter((d) => !d.sure)
    .map((d) => partOf(t, d.id))
    .filter((x): x is TaskPart => !!x && ASIDE.has(x.state));
  const back =
    p.resumed &&
    ![...own(t.ops, p), ...own(t.changes, p)].some((x) => x.at > p.resumed!.at);
  const touched = appliedIn(t, p).flatMap((c) => c.files);
  return [
    `NOW ${name(p, 200)}${text ? "" : place(p)}`,
    ...(back
      ? [
          `The work on it was interrupted (${p.resumed!.stage}). What ran last may not have ended: ${touched.length > 0 ? `look at ${[...new Set(touched)].slice(0, 4).join(", ")} as it is now` : "nothing was changed for it yet"}, then go on where it stood. What is done is not done again.`,
        ]
      : []),
    ...(text
      ? [
          `In the words of the user:\n${text.length > SHOWN_TEXT ? `${text.slice(0, SHOWN_TEXT)}… (get_task_state evidence="${p.id}" gives all of it)` : text}`,
        ]
      : []),
    ...(p.said ?? []).map((s) => `Said since: ${s}`),
    ...(p.tried ?? []).map((s) => `It was given up before: ${s}`),
    ...(p.circle
      ? [`${p.circle}: each is said to need the next. Tell the user.`]
      : []),
    ...near.slice(-4).map(
      (x) =>
        `${x.id} (${standingOf(t, x)}) changed ${x
          .handoff!.changed.map((c) => c.file)
          .slice(0, 4)
          .join(", ")}${x.note ? `: ${clip(x.note, 160)}` : ""}. Keep that.`,
    ),
    ...open.map(
      (x) =>
        `It mentions ${x.id}, which is ${x.state}: check whether that stands in the way.`,
    ),
  ];
}

const FIRST: Record<string, string> = {
  finding:
    "Check in the code whether it is as the finding says, with the callers it is about",
  bug: "Find the cause in the code",
  feature: "See how the project does such things, only as far as this needs it",
  refactoring: "Find all places it is about",
  test: "Read what is to be tested and one test next to it",
  docs: "Read the text and the code it describes",
  question: "Look up what answers it",
};

/** What is to be done next for the task under way. */
export function nextForItem(
  t: TaskLedger,
  p: TaskPart,
  noTests = false,
): string {
  const say = (status: string, note: string) =>
    `update_plan item={"id":"${p.id}","status":"${status}","note":"${note}"}`;
  const waits = t.changes.find((c) => c.state === "pending");
  if (waits) return `The edit of ${waits.files[0]} waits for the user.`;
  const step = t.steps.find(
    (s) => "state" in s && (s.state === "in_progress" || s.state === "pending"),
  );
  if (p.kind === "question")
    return `${FIRST.question}, then ${say("done", "the answer, with files and lines")}.`;
  switch (stageOfPart(t, p)) {
    case "investigating":
      return `${FIRST[p.kind ?? "bug"]}. Then the smallest change for ${p.id} and nothing else.`;
    case "implementing":
      return step
        ? `${step.text}.`
        : `Make the smallest change for ${p.id} now${p.kind === "docs" ? "" : ", with a test that has the example from its text"}. If there is nothing to change: ${say("not_needed", "what shows it")}.`;
    case "correcting": {
      const v = runsOf(t, p).find((x) => !x.passed)!;
      return `${clip(v.label, 100)} did not pass (${v.summary}). Correct that for ${p.id}, then run it again.`;
    }
    case "verifying":
      return p.kind === "docs"
        ? `${say("done", "what changed")}.`
        : noTests
          ? `Check the diff, then ${say("done", "cause and change; not tested")}.`
          : `Now ${runTests(testsOf(t, p))}, and if it passes ${say("done", "cause and change")}. Both can go in one answer.`;
    default:
      return step
        ? `${step.text}. When nothing is left: ${say("done", "cause and change")}.`
        : `${p.id} is changed and its tests pass: ${say("done", "cause and change")}. Then the next task begins.`;
  }
}

/** Test files whose last run is older than the last change of the task, once all tasks have ended. */
export function lastRunDue(t: TaskLedger): string[] {
  const done = (t.parts ?? []).filter((p) => p.state === "done" && p.verified);
  if (done.length < 2) return [];
  const at = lastChangeAt(t);
  const runs = t.verifications.filter(
    (v) => v.at >= at && v.passed && !v.stale,
  );
  return [
    ...new Set(
      done.flatMap((p) =>
        (p.handoff?.checks ?? [])
          .filter((c) => !runs.some((v) => covers(v.label, c.label)))
          .flatMap((c) => filesOfRun(c.label)),
      ),
    ),
  ];
}
/** All that was verified on its own was run once more after the last change. */
export const verifiedTogether = (t: TaskLedger) =>
  itemized(t) && lastRunDue(t).length === 0;

const NO_TESTS =
  /\b(?:do not|don't|dont|without|no need to|never)\s+(?:run|execut|start)\w*[^.\n]{0,40}\b(?:tests?|specs?|anything|them|it|suites?)\b/i;
/** The user does not want tests to be run. */
export const testsUnwanted = (t: TaskLedger): boolean =>
  [t.request, ...t.followUps].some((x) => NO_TESTS.test(x));

/** How it has ended, by groups: for the report of the model, and for the panel. */
export function outcome(t: TaskLedger): { title: string; parts: TaskPart[] }[] {
  const parts = t.parts ?? [];
  const sound = (p: TaskPart) => p.state === "done" && !partDoubt(t, p);
  return [
    {
      title: "Completed and verified",
      parts: parts.filter((p) => sound(p) && p.verified),
    },
    {
      title: "Nothing to change",
      parts: parts.filter((p) => sound(p) && !p.verified && p.nothing),
    },
    {
      title: "Completed, not verified",
      parts: parts.filter(
        (p) => p.state === "done" && !(sound(p) && (p.verified || p.nothing)),
      ),
    },
    { title: "Blocked", parts: parts.filter((p) => p.state === "blocked") },
    { title: "Failed", parts: parts.filter((p) => p.state === "failed") },
    {
      title: "Waiting for another task",
      parts: parts.filter(
        (p) => p.state === "open" && waitsFor(t, p).length > 0,
      ),
    },
    {
      title: "Not begun",
      parts: parts.filter(
        (p) =>
          p.state === "active" ||
          p.state === "deferred" ||
          (p.state === "open" && waitsFor(t, p).length === 0),
      ),
    },
    {
      title: "Left out by the user",
      parts: parts.filter((p) => p.state === "skipped"),
    },
  ].filter((g) => g.parts.length > 0);
}

export function renderOutcome(t: TaskLedger): string[] {
  return outcome(t).flatMap((g) => [
    `${g.title}:`,
    ...g.parts.map((p) => {
      const why =
        p.state === "blocked" || p.state === "failed"
          ? `${p.blocker?.why}${p.blocker?.needs ? `; needs ${p.blocker.needs}` : ""}`
          : p.state === "open" || p.state === "skipped"
            ? standingOf(t, p)
            : [
                p.note,
                ...(p.handoff?.changed.length
                  ? [
                      `files: ${p.handoff.changed
                        .map((c) => c.file)
                        .slice(0, 6)
                        .join(", ")}`,
                    ]
                  : []),
                ...(p.handoff?.checks.length
                  ? [p.handoff.checks.at(-1)!.summary]
                  : []),
                ...(p.unverified ? [`not verified: ${p.unverified}`] : []),
              ]
                .filter(Boolean)
                .join("; ");
      return `- ${p.id} ${clip(p.title, 90)}: ${clip(why, 300)}`;
    }),
  ]);
}

/** Tasks that keep the whole from being done, and that a final answer has to name. */
export const unresolved = (t: TaskLedger): TaskPart[] =>
  (t.parts ?? []).filter((p) => !ENDED.has(p.state));

/** Whether there is a next one that does not need the user. */
export const canGoOn = (t: TaskLedger): boolean =>
  !!currentPart(t) || !!nextPart(t);

/** The text of a task and what was done for it, by its id. */
export function showItem(t: TaskLedger, id: string): string | undefined {
  const p = partOf(t, id);
  if (!p) return undefined;
  return [
    `${name(p, 300)}: ${standingOf(t, p)}`,
    ...(p.text ? [p.text] : [place(p)]),
    ...(p.said ?? []).map((s) => `Said since: ${s}`),
    ...(p.note ? [`Note: ${p.note}`] : []),
    ...(p.blocker
      ? [`${p.state}: ${p.blocker.why}; needs ${p.blocker.needs ?? "-"}`]
      : []),
    ...(p.handoff
      ? [
          `Changed: ${p.handoff.changed.map((c) => c.file).join(", ") || "nothing"}`,
          ...p.handoff.checks.map(
            (c) => `${c.label}: ${c.outcome}, ${c.summary}`,
          ),
          ...(p.handoff.refs.length
            ? [`Results: ${p.handoff.refs.join(", ")}`]
            : []),
        ]
      : []),
  ].join("\n");
}

/**
 * The message of the user without the text of its tasks. The model gets one of them at a time, at the
 * end of the request; with all of them in view it works on all of them.
 */
export function withoutItems(t: TaskLedger, message: string): string {
  if (!itemized(t)) return message;
  const list = itemsIn(message);
  // only what is really on the list may be left out
  if (
    !list?.items.every((i) =>
      t.parts!.some(
        (p) =>
          p.text === words(redactSecretText(i.text)) ||
          p.said?.includes(said(i.text, 1200)),
      ),
    )
  )
    return message;
  const ids = list.items.map((i) => i.id);
  return [
    list.intro,
    `[Here the user lists ${ids.length} tasks: ${ids.join(", ")}. The extension keeps them word by word and gives them one at a time: the one to work on is under NOW at the end of this request, with its text. Work on that one only. If another one matters for it, get_task_state evidence="${ids.at(-1)}" shows it.]`,
    list.outro,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** A list in a message that asks for changes becomes the plan; anything else stays one task. */
export function itemsToTake(text: string): RequestItems | undefined {
  const list = itemsIn(text);
  if (!list) return undefined;
  const reported = list.items.some((i) => i.severity || !i.id.startsWith("#"));
  return reported ||
    isImplementationRequest(text) ||
    list.items.some((i) => isImplementationRequest(i.title))
    ? list
    : undefined;
}

/** Files that another open task names and this one does not. */
export function belongsElsewhere(
  t: TaskLedger,
  file: string,
): TaskPart | undefined {
  const p = currentPart(t);
  if (!p?.text) return undefined;
  const same = (a: string, b: string) =>
    a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
  const names = (x: TaskPart) =>
    [...(x.files ?? []), ...(x.said ?? []).flatMap(filesIn)].some((f) =>
      same(f.path, file),
    );
  if (
    names(p) ||
    appliedIn(t, p).some((c) => c.files.some((f) => same(f, file)))
  )
    return undefined;
  return t.parts!.find((x) => x !== p && !ENDED.has(x.state) && names(x));
}
