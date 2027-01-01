import { itemsIn, mentions, type RequestItems } from "./taskItems";
import {
  currentPart,
  findingsOf,
  itemized,
  openParts,
  partDoubt,
  partHint,
  partView,
  renderParts,
  showHandoff,
  type TaskPart,
} from "./taskParts";
import {
  heard,
  itemsToTake,
  lastRunDue,
  nextForItem,
  outcome,
  questionsDue,
  renderNow,
  renderOutcome,
  renderPlan,
  resumed as takenUpAgain,
  standingOf,
  takeItems,
  takeItemsLater,
  testsUnwanted,
  wake,
} from "./taskPlan";
import { type Counts, renderCounts } from "./toolHealth";
import { redactSecretText, similarity } from "../tools/memory/memoryStore";
import { BuiltInToolNames } from "../tools/builtIn";
import { PlanStep } from "../tools/memory/plan";
import { stripAnsi } from "./ansi";
import { inferRole } from "./contextMap";
import { FileReview, renderReview, reviewed, SeenFile } from "./fileReview";
import { estimateTokens } from "./tokenEstimate";

/**
 * The durable record of one task: what was asked, what is known, what was done and what proves it.
 *
 * It belongs to the workspace, not to a chat session: a task outlives the session it was started
 * in and is picked up by its own id. RuntimeState (runtimeState.ts) stays what it is, the live
 * state of the request being worked on; the ledger is fed from it and from tool results and is the
 * only part that is kept per task on disk (taskStore.ts).
 *
 * Pure data and functions, no Node or IDE imports. It holds one-line summaries, paths and line
 * numbers, never file contents, command output or the conversation.
 */

export type LedgerStatus =
  | "active"
  | "waiting"
  | "interrupted"
  | "blocked"
  | "failed"
  | "completed"
  | "abandoned";

export type LedgerStepState =
  | "pending"
  | "in_progress"
  | "completed"
  /** It was completed, and something happened since that puts it in doubt. */
  | "needs_verification"
  | "blocked"
  | "superseded";

export interface LedgerStep {
  text: string;
  state: LedgerStepState;
  /** What shows that it was done: summaries of operations, never the model's word. */
  evidence: string[];
  /** Ids of the results behind that (`E4`). */
  refs?: string[];
  /** What it takes to count as done, for steps where that can be told. */
  needs?: "edit" | "run" | "lookup";
  /** Why it is blocked or in doubt. */
  note?: string;
}

export type CriterionKind =
  /** files were changed */
  | "change"
  /** a test file was added or changed */
  | "test-change"
  /** tests were executed after the last change */
  | "tests-run"
  /** tests passed after the last change */
  | "tests-pass"
  /** build, lint or type check passed after the last change */
  | "checks-pass";

export interface Criterion {
  text: string;
  kind: CriterionKind;
}

export type FindingKind =
  | "fact"
  | "convention"
  | "decision"
  | "hypothesis"
  | "failed-approach"
  | "unknown";

export type HypothesisState =
  "unconfirmed" | "supported" | "confirmed" | "disproved" | "superseded";

export const HYPOTHESIS_STATES: HypothesisState[] = [
  "unconfirmed",
  "supported",
  "confirmed",
  "disproved",
  "superseded",
];

export interface Finding {
  /** `F3`: how an archived one is asked for. */
  id?: string;
  kind: FindingKind;
  text: string;
  /** hypotheses only */
  state?: HypothesisState;
  evidence?: string;
  /** Results it rests on. Without any it is only what the model said. */
  refs?: string[];
  /** What it rests on changed since: why it may not hold any more. */
  stale?: string;
  /** The part of the task it was found out in (see taskParts.ts). */
  part?: string;
}

export interface LedgerOp {
  key: string;
  /** Id of the result: `E4`. */
  ref?: string;
  tool: string;
  target: string;
  status: "ok" | "failed";
  summary: string;
  version?: string;
  novel: boolean;
  /** Run by a tool that can change things, unlike one that only looks. */
  effect?: boolean;
  /** How often it was asked for, repeats that did not run included. */
  asked: number;
  /** How often it was really executed. */
  runs?: number;
  /** When the last execution ended, and how long it took. */
  at: number;
  ms?: number;
  /** Repository and commit it is about, for Git results. */
  repo?: string;
  head?: string;
  /** What it depends on changed since: why it does not hold any more. */
  stale?: string;
  /** From before a restart, and nothing tells whether it still holds. */
  unchecked?: boolean;
  /** The model got only a part of it so far. */
  partial?: boolean;
  /** The part of the task it was run for, and others that have used the result. */
  part?: string;
  also?: string[];
}

export interface LedgerChange {
  /** toolCallId; also the id of the edit in the task history */
  op: string;
  tool: string;
  files: string[];
  state: "pending" | "applied" | "rejected" | "failed";
  at: number;
  /** The part of the task it was made for. */
  part?: string;
  /** What was found in the files after it was applied (see edit/journal/inspect.ts). */
  found?: {
    onDisk: boolean;
    /** The file is not there at all: removed since, or created only in the editor. */
    gone?: boolean;
    added: number;
    removed: number;
  };
}

export interface LedgerCommit {
  hash: string;
  subject: string;
  files: string[];
}

export interface Verification {
  op: string;
  /** Id of the result with the complete output. */
  ref?: string;
  kind: "tests" | "checks";
  label: string;
  passed: boolean;
  /** It ran, but the output does not say how it ended. Not taken for passed. */
  unclear?: boolean;
  summary: string;
  at: number;
  /** Files it was about are not what they were, though nothing here changed them. */
  stale?: string;
  /** The part of the task it was run for. */
  part?: string;
}

export interface LedgerEvent {
  at: number;
  kind:
    | "loop"
    | "resumed"
    | "blocked"
    | "interrupted"
    /** a known call was made again, and why */
    | "retry"
    /** a step that counted as done is open again */
    | "reopened"
    /** Git results of different repositories or commits */
    | "git"
    /** the older conversation was replaced, or could not be */
    | "compaction"
    /** a part of the task has ended */
    | "part";
  text: string;
}

export interface LedgerMetrics {
  toolCalls: number;
  unique: number;
  reused: number;
  prevented: number;
  linesNotReread: number;
  loops: number;
  noProgress: number;
  maxNoProgress: number;
  /** Milliseconds of work, from the start of the task. */
  firstEditAt?: number;
  verifiedAt?: number;
  /** Tool calls up to and including the first applied edit, and the run that verified it. */
  callsToEdit?: number;
  callsToVerify?: number;
  /** Calls of the tools that ended in an error. */
  failed: number;
  /** Results that stopped being current. */
  invalidated: number;
  /** Known calls made again for a reason. */
  retries: number;
  /** Results handed back because the model could not see them any more. */
  restored: number;
  /** Requests to the model, and the compactions and shortened results on the way. */
  requests: number;
  compactions: number;
  condensed: number;
  /** Largest and latest request, in tokens as the extension counts them. */
  maxTokens: number;
  lastTokens: number;
  toolMs: number;
  modelMs: number;
  /** Tokens of results that were left out before they got into a request (estimated). */
  capped: number;
  /** As the server counted them, and those it still had processed; 0 where it does not say. */
  promptTokens: number;
  cachedTokens: number;
  /** What the model wrote, and the time from its first token to its last. */
  writtenTokens?: number;
  writingMs?: number;
  /** Answers with tool calls, those with more than one, all their calls, and the most in one. */
  answers?: number;
  answersWithSeveral?: number;
  callsAsked?: number;
  /** What became of the calls (see toolHealth.ts). */
  calls?: Counts;
  mostCalls?: number;
  /** What the extension read before the first step. */
  start?: { refs: string[]; considered: number; ms: number };
}

export interface TaskLedger {
  v: 1;
  id: string;
  workspace: string;
  repo?: string;
  /** Sessions that worked on it, newest last. */
  sessions: string[];
  /** First request, and later ones that belong to it. */
  request: string;
  followUps: string[];
  deliverable: string;
  implementation: boolean;
  criteria: Criterion[];
  createdAt: number;
  updatedAt: number;
  lastProgressAt: number;
  rev: number;
  status: LedgerStatus;
  steps: LedgerStep[];
  /** The tasks in it, or parts of one too big for one plan; `steps` are those of the part under way. */
  parts?: TaskPart[];
  /** The user wants the parts in the order in which they are written. */
  inOrder?: boolean;
  /** The model was told to run the tests of all parts once more at the end. */
  finalRun?: boolean;
  findings: Finding[];
  /** What there was no room for any more. Nothing is deleted: it can be searched. */
  archive: Finding[];
  lastFinding: number;
  /** What is known about the files that were read. */
  reviews: FileReview[];
  lastReview: number;
  /** What the model said comes next, where the plan does not say it. */
  intention?: string;
  /** Commits that were looked at, or found by a search or a file's history. */
  commits: LedgerCommit[];
  ops: LedgerOp[];
  changes: LedgerChange[];
  verifications: Verification[];
  blocker?: string;
  /** Number of the last evidence id given out. */
  lastRef: number;
  /** Lookups granted beyond the usual ones, for questions that were named. */
  extraLookups: number;
  failures: string[];
  events: LedgerEvent[];
  metrics: LedgerMetrics;
}

export interface TaskSummary {
  id: string;
  request: string;
  status: LedgerStatus;
  updatedAt: number;
  done: number;
  total: number;
  files: string[];
  /** Ids of the tasks in it, where the user has listed several. */
  parts?: string[];
}

const MAX = {
  /** All of a long review; what is not kept here is gone after a restart. */
  request: 24_000,
  /** So much of it goes with a request to the model, and is compared with other requests. */
  shown: 1200,
  followUps: 6,
  followUp: 300,
  ops: 60,
  findings: 40,
  archive: 400,
  reviews: 40,
  commits: 15,
  text: 300,
  changes: 60,
  verifications: 30,
  events: 80,
  failures: 8,
  sessions: 12,
  steps: 30,
  evidence: 3,
};

const clip = (s: string, max: number) =>
  s.length > max ? `${s.slice(0, max - 1)}…` : s;
const line = (s: string, max = MAX.text) =>
  clip(redactSecretText(s).replace(/\s+/g, " ").trim(), max);
export const isTestFile = (p: string) => inferRole(p) === "test";
/** A test, as opposed to what tests are built from: a new one can be modelled on it. */
export const isSpec = (p: string) =>
  isTestFile(p) &&
  !/(^|[/._-])(fixtures?|seeds?|mocks?|support|helpers?|utils?|factor(y|ies)|setup)([/._-]|$)/i.test(
    p,
  );

// ---------------------------------------------------------------- the request

const IMPLEMENT_VERB =
  /\b(implement|fix|add|update|modify|change|refactor|create|write|build|remove|delete|rename|migrate|replace|set up|integrate|extend|convert|rewrite|apply|patch|make)\b/i;
const ANALYSIS_LEAD =
  /^\s*(what|why|how\s+(does|do|is|are|can|would|should)|where|which|who|when|explain|describe|summari[sz]e|review|analy[sz]e|list|tell me|show me|is there|are there|does|do you)\b/i;
export const CONTINUE_LEAD =
  /^\s*(continue|resume|keep going|go on|finish( it| this)?)\b/i;

/** About rows and numbers, not about code that works with them: its result is not in a source file. */
const DATA_SUBJECT =
  /\b(?:(?:in|from|of|on|to) (?:the |my |our |this )?(?:[\w-]+ )?(?:database|db|data ?set)|database connection)\b|\.(?:csv|tsv|jsonl|ndjson|db|sqlite3?)\b/i;
const CODE_SUBJECT =
  /\b(?:class|function|method|component|endpoint|service|module|entity|entities|migrations?|tests?|specs?|code|scripts?|api|controller|interface|dto|repository|import|importer|parser|seed(?:er)?s?|schema|bug|hook|page|command|config)\b|\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|cs|sql|ya?ml|vue|svelte)\b/i;
export const isDataTask = (text: string) =>
  DATA_SUBJECT.test(text) && !CODE_SUBJECT.test(text);

/** The user wants something changed in the project, as opposed to an answer. */
export function isImplementationRequest(text: string): boolean {
  return (
    IMPLEMENT_VERB.test(text) && !ANALYSIS_LEAD.test(text) && !isDataTask(text)
  );
}

const TEST_NOUN =
  "(?:e2e|unit|integration|regression)?[\\s-]*(?:tests?|specs?)";
const TEST_TASK = new RegExp(
  `\\b(?:add|create|write|implement|extend|cover)\\b[^.\\n]{0,60}\\b(?:auto)?${TEST_NOUN}\\b`,
  "i",
);
export function isTestTask(text: string): boolean {
  return TEST_TASK.test(text) && !ANALYSIS_LEAD.test(text);
}

/** What the user will look for when the task is done: the sentence that asks for a change. */
function deliverableOf(request: string): string {
  const parts = request
    .split(/\n+|(?<=[.!?])\s+/)
    .map((s) => s.replace(/^[\s#>*\-\d.)]+/, "").trim())
    .filter((s) => s.length > 3);
  // "create me a test" says less than the title of the ticket that follows
  const says = (x: string) =>
    new Set(x.toLowerCase().match(/[\p{L}\p{N}_/:.-]{4,}/gu) ?? []).size;
  const tests = parts.filter((s) => TEST_TASK.test(s));
  const first = tests[0];
  const asking =
    (first && says(first) < 4
      ? [...tests].sort((a, b) => says(b) - says(a))[0]
      : first) ??
    parts.find((s) => IMPLEMENT_VERB.test(s) && !ANALYSIS_LEAD.test(s));
  const said = (asking ?? parts[0] ?? request).replace(
    /^(?:then|and|also|please|now)[, ]+/i,
    "",
  );
  return line(said.charAt(0).toUpperCase() + said.slice(1), 220);
}

function defaultCriteria(request: string): Criterion[] {
  if (!isImplementationRequest(request)) return [];
  if (isTestTask(request)) {
    return [
      { text: "The test is written in a test file", kind: "test-change" },
      { text: "The test was executed", kind: "tests-run" },
    ];
  }
  return [{ text: "The requested change is in the files", kind: "change" }];
}

/** What it takes to show that a criterion the model or the user wrote is met. */
export function criterionKind(text: string): CriterionKind {
  if (/\b(tests?|specs?|suite)\b/i.test(text)) {
    if (/\b(pass|green|succeed|successful)/i.test(text)) return "tests-pass";
    if (/\b(run|ran|execut)/i.test(text)) return "tests-run";
    return "test-change";
  }
  if (/\b(lint|type-?check|typecheck|build|compile|tsc)\w*\b/i.test(text))
    return "checks-pass";
  return "change";
}

// ------------------------------------------------------------------ lifecycle

export function createLedger(params: {
  id: string;
  workspace: string;
  repo?: string;
  sessionId: string;
  request: string;
  now: number;
  /** The separate tasks in it (see taskItems.ts). */
  items?: RequestItems;
}): TaskLedger {
  const request = clip(redactSecretText(params.request).trim(), MAX.request);
  const t: TaskLedger = {
    v: 1,
    id: params.id,
    workspace: params.workspace,
    repo: params.repo,
    sessions: [params.sessionId],
    request,
    followUps: [],
    deliverable: deliverableOf(request),
    implementation: isImplementationRequest(request),
    criteria: defaultCriteria(request),
    createdAt: params.now,
    updatedAt: params.now,
    lastProgressAt: params.now,
    rev: 1,
    status: "active",
    steps: [],
    findings: [],
    archive: [],
    lastFinding: 0,
    reviews: [],
    lastReview: 0,
    commits: [],
    ops: [],
    changes: [],
    verifications: [],
    lastRef: 0,
    extraLookups: 0,
    failures: [],
    events: [],
    metrics: {
      toolCalls: 0,
      unique: 0,
      reused: 0,
      prevented: 0,
      linesNotReread: 0,
      loops: 0,
      noProgress: 0,
      maxNoProgress: 0,
      failed: 0,
      invalidated: 0,
      retries: 0,
      restored: 0,
      requests: 0,
      compactions: 0,
      condensed: 0,
      maxTokens: 0,
      lastTokens: 0,
      toolMs: 0,
      modelMs: 0,
      capped: 0,
      promptTokens: 0,
      cachedTokens: 0,
    },
  };
  if (params.items) takeItems(t, params.items, params.now);
  return t;
}

/** An id for a result, never given out twice in a task. */
export function nextRef(t: TaskLedger): string {
  return `E${++t.lastRef}`;
}

function touch(t: TaskLedger, now: number) {
  t.rev++;
  t.updatedAt = now;
}

export function isUnfinished(t: { status: LedgerStatus }): boolean {
  return t.status !== "completed" && t.status !== "abandoned";
}

export function setLedgerStatus(
  t: TaskLedger,
  status: LedgerStatus,
  now: number,
): boolean {
  if (t.status === status) return false;
  t.status = status;
  touch(t, now);
  return true;
}

export function addEvent(
  t: TaskLedger,
  kind: LedgerEvent["kind"],
  text: string,
  now: number,
) {
  t.events.push({ at: now, kind, text: line(text) });
  t.events.splice(0, t.events.length - MAX.events);
  touch(t, now);
}

/** The task goes on in this session, with what the user said now. */
export function continueLedger(
  t: TaskLedger,
  sessionId: string,
  text: string,
  now: number,
  /** A list of tasks in it is taken over (see taskPlan.ts). */
  withItems = false,
) {
  const resumed = t.sessions[t.sessions.length - 1] !== sessionId;
  t.sessions = [...t.sessions.filter((s) => s !== sessionId), sessionId].slice(
    -MAX.sessions,
  );
  const said = line(text, MAX.followUp);
  if (said && !CONTINUE_LEAD.test(said) && !sameRequest(said, t.request)) {
    t.followUps.push(said);
    t.followUps.splice(0, t.followUps.length - MAX.followUps);
    if (!t.implementation && isImplementationRequest(text)) {
      t.implementation = true;
      t.deliverable = deliverableOf(text);
      t.criteria = defaultCriteria(text);
    }
  }
  const list = withItems && !itemized(t) ? itemsToTake(text) : undefined;
  if (list)
    takeItemsLater(t, list, t.implementation && !completion(t).done, now);
  else if (said) heard(t, text, now);
  if (resumed || t.status === "interrupted" || t.status === "failed")
    takenUpAgain(t, now);
  t.blocker = undefined;
  if (resumed) addEvent(t, "resumed", "continued in another conversation", now);
  t.status = "active";
  touch(t, now);
}

// ------------------------------------------------------- which task is this?

const TICKET = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/g;
function tickets(text: string): Set<string> {
  return new Set(text.match(TICKET) ?? []);
}

function sameRequest(a: string, b: string): boolean {
  const ta = tickets(a);
  if ([...tickets(b)].some((t) => ta.has(t))) return true;
  return similarity(clip(a, MAX.shown), clip(b, MAX.shown)) >= 0.6;
}

const REFINES =
  /^\s*(also|and|now|then|no\b|not\b|yes|ok|okay|instead|but|use|try|actually|wait|please|same|it|that|this|you)\b/i;

export type TaskChoice =
  | { action: "continue"; id: string }
  | { action: "ask"; ids: string[] }
  | { action: "new" };

/**
 * Which task a message is about. `current` is the task of this session, `others` the unfinished
 * ones of the same workspace. A task is only taken up again when the message says so or repeats its
 * request, and never when that fits several: then the user is asked.
 */
export function chooseTask(
  text: string,
  current: TaskLedger | undefined,
  others: TaskSummary[],
): TaskChoice {
  const wantsMore = CONTINUE_LEAD.test(text);
  const asksForWork = isImplementationRequest(text) || !!itemsToTake(text);
  if (current) {
    if (isUnfinished(current)) {
      if (aboutTheList(text, current))
        return { action: "continue", id: current.id };
      const separate =
        !wantsMore &&
        !REFINES.test(text) &&
        asksForWork &&
        text.trim().length > 80 &&
        !sameRequest(text, current.request) &&
        similarity(text, current.request) < 0.2;
      if (!separate) return { action: "continue", id: current.id };
    } else if (wantsMore || !asksForWork) {
      return { action: "continue", id: current.id };
    }
  }
  const candidates = others.filter((o) => o.id !== current?.id);
  const same = candidates.filter((o) => sameRequest(text, o.request));
  if (same.length === 1) return { action: "continue", id: same[0].id };
  if (same.length > 1) return { action: "ask", ids: same.map((o) => o.id) };
  if (wantsMore && candidates.length > 0) {
    // "continue the supplier export": words that point at one of them
    const said = text.replace(CONTINUE_LEAD, "");
    const scored = candidates
      .map((o) => ({ id: o.id, score: overlap(said, o.request) }))
      .sort((a, b) => b.score - a.score);
    if (scored[0].score > 0 && scored[0].score > (scored[1]?.score ?? 0))
      return { action: "continue", id: scored[0].id };
    return candidates.length === 1
      ? { action: "continue", id: candidates[0].id }
      : { action: "ask", ids: candidates.map((o) => o.id) };
  }
  return { action: "new" };
}

/** Of a list under way: one of its tasks is named, or more of the same series come. */
function aboutTheList(text: string, t: TaskLedger): boolean {
  if (!itemized(t)) return false;
  const list = itemsIn(text);
  if (!list) return t.parts!.some((p) => mentions(text, p.id));
  const letters = (id: string) => id.replace(/[-_ ]?\d.*$/, "");
  const known = list.items.filter((i) => t.parts!.some((p) => p.id === i.id));
  // all of them are there, and none is the same: another list with the same numbers
  if (known.length === list.items.length)
    return known.some((i) =>
      t.parts!.some(
        (p) => p.id === i.id && similarity(p.title, i.title) >= 0.3,
      ),
    );
  return list.items.some(
    (i) =>
      !i.id.startsWith("#") &&
      t.parts!.some((p) => letters(p.id) === letters(i.id)),
  );
}

const GENERIC =
  /^(the|this|that|task|work|with|from|please|last|previous|where|left|off|you|were)$/;
function overlap(said: string, request: string): number {
  const words = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((w) => w.length > 2 && !GENERIC.test(w)),
    );
  const r = words(request);
  return [...words(said)].filter((w) => r.has(w)).length;
}

// ------------------------------------------------------------------ recording

export function progressed(t: TaskLedger, now: number) {
  t.lastProgressAt = now;
  t.metrics.noProgress = 0;
}

export function recordOp(
  t: TaskLedger,
  op: Omit<LedgerOp, "asked" | "at" | "runs">,
  now: number,
) {
  t.metrics.toolCalls++;
  if (op.status === "failed") t.metrics.failed++;
  t.metrics.toolMs += op.ms ?? 0;
  const i = t.ops.findIndex((o) => o.key === op.key);
  const asked = i >= 0 ? t.ops[i].asked + 1 : 1;
  const runs = i >= 0 ? (t.ops[i].runs ?? 1) + 1 : 1;
  if (i >= 0) t.ops.splice(i, 1);
  else t.metrics.unique++;
  t.ops.push({
    ...op,
    target: line(op.target, 120),
    summary: line(op.summary, 200),
    asked,
    runs,
    at: now,
    ...ofPart(t),
  });
  t.ops.splice(0, t.ops.length - MAX.ops);
  if (op.novel) progressed(t, now);
  else noteIdle(t);
  touch(t, now);
}

/** What is recorded now belongs to the part under way. */
const ofPart = (t: TaskLedger): { part?: string } => {
  const part = currentPart(t)?.id;
  return part ? { part } : {};
};

function noteIdle(t: TaskLedger) {
  t.metrics.noProgress++;
  t.metrics.maxNoProgress = Math.max(
    t.metrics.maxNoProgress,
    t.metrics.noProgress,
  );
}

/**
 * A result does not hold any more. What rests on it is marked: findings, and completed steps that
 * were about looking something up, unless it was the task itself that changed the file.
 */
export function invalidateOp(
  t: TaskLedger,
  key: string,
  why: string,
  now: number,
) {
  const op = t.ops.find((o) => o.key === key && !o.stale);
  if (!op) return;
  op.stale = line(why, 120);
  t.metrics.invalidated++;
  const { ref } = op;
  if (ref) {
    for (const f of t.findings)
      if (f.refs?.includes(ref)) f.stale = `${ref}: ${op.stale}`;
    // the task changing a file does not undo what was found out before; a status of the work tree
    // or a search is about all files, so there any change of the task counts
    const oneFile = /^(read_|file_outline)/.test(op.tool);
    const ours = t.changes.some(
      (c) =>
        (c.state === "applied" || c.state === "pending") &&
        (!oneFile || c.files.some((f) => samePath(f, op.target))),
    );
    const review = oneFile
      ? t.reviews.find((r) => samePath(r.path, op.target))
      : undefined;
    if (review) review.stale = op.stale;
    // what a blocked part had looked at is not what it was: that may be what it has waited for
    if (!ours && oneFile) wake(t, op, now);
    if (!ours)
      for (const s of t.steps)
        if (s.needs === "lookup" && s.refs?.includes(ref))
          reopen(t, s, `${ref} is out of date: ${op.stale}`, now);
  }
  touch(t, now);
}

const samePath = (a: string, b: string) =>
  a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);

function reopen(t: TaskLedger, s: LedgerStep, why: string, now: number) {
  if (s.state !== "completed") return;
  s.state = "needs_verification";
  s.note = line(why, 160);
  addEvent(t, "reopened", `${s.text}: ${why}`, now);
}

/** A known call is made again; the reason is kept, so a repetition can be told from a need. */
export function recordRetry(
  t: TaskLedger,
  what: string,
  why: string,
  now: number,
) {
  t.metrics.retries++;
  addEvent(t, "retry", `${what}: ${why}`, now);
}

/** A repeat that was answered from what is known, or refused. */
export function recordRepeat(
  t: TaskLedger,
  key: string,
  kind: "reused" | "prevented",
  now: number,
) {
  t.metrics.toolCalls++;
  t.metrics[kind]++;
  const op = t.ops.find((o) => o.key === key);
  if (op) op.asked++;
  const { part } = ofPart(t);
  if (op && part && op.part !== part && !op.also?.includes(part))
    op.also = [...(op.also ?? []), part];
  noteIdle(t);
  touch(t, now);
}

export function recordChange(
  t: TaskLedger,
  change: Omit<LedgerChange, "at">,
  now: number,
): boolean {
  const known = t.changes.find((c) => c.op === change.op);
  if (known?.state === change.state) return false;
  if (known) {
    known.state = change.state;
    known.at = now;
  } else {
    t.changes.push({ ...change, at: now, ...ofPart(t) });
    t.changes.splice(0, t.changes.length - MAX.changes);
  }
  if (change.state === "applied") {
    t.metrics.firstEditAt ??= now - t.createdAt;
    t.metrics.callsToEdit ??= t.metrics.toolCalls;
    progressed(t, now);
    for (const s of t.steps)
      if (s.needs === "run")
        reopen(t, s, `${change.files.join(", ")} changed since`, now);
  } else if (change.state === "failed") {
    addFailure(t, `${change.tool} on ${change.files.join(", ")} failed`);
  }
  touch(t, now);
  return true;
}

export function addFailure(t: TaskLedger, text: string) {
  const f = line(text, 200);
  if (t.failures.includes(f)) return;
  t.failures.push(f);
  t.failures.splice(0, t.failures.length - MAX.failures);
}

export function recordVerification(
  t: TaskLedger,
  v: Omit<Verification, "at">,
  now: number,
) {
  t.verifications = t.verifications.filter((x) => x.op !== v.op);
  t.verifications.push({
    ...v,
    label: line(v.label, 400),
    summary: line(v.summary, 200),
    at: now,
    ...ofPart(t),
  });
  t.verifications.splice(0, t.verifications.length - MAX.verifications);
  progressed(t, now);
  if (!v.passed)
    addFailure(
      t,
      `${v.label}: ${v.unclear ? "outcome unclear, " : ""}${v.summary}${v.ref ? ` [${v.ref}]` : ""}`,
    );
  const wantsPass = t.criteria.some((c) => c.kind === "tests-pass");
  for (const s of t.steps) {
    if (s.needs !== "run" && s.needs !== "edit") continue;
    // a test that shows the bug may fail; it is in doubt only where it has to pass
    if (!v.passed && (wantsPass || !isTestTask(t.request)))
      reopen(
        t,
        s,
        `${v.label}: ${outcomeOf(v).toLowerCase()}, ${v.summary}`,
        now,
      );
    else if (
      s.state === "needs_verification" ||
      // it waited for this run
      (s.state === "blocked" && s.needs === "run" && !v.unclear)
    ) {
      if (s.state === "blocked" && t.blocker?.startsWith(clip(s.text, 60)))
        t.blocker = undefined;
      s.state = "completed";
      s.note = undefined;
      s.evidence = [clip(`${line(v.label, 80)}: ${v.summary}`, 120)];
    }
  }
  if (t.implementation && criteriaState(t).every((c) => c.met)) {
    t.metrics.verifiedAt ??= now - t.createdAt;
    t.metrics.callsToVerify ??= t.metrics.toolCalls;
  }
  touch(t, now);
}

export const speed = (tokens: number, ms: number) =>
  `${((tokens / Math.max(1, ms)) * 1000).toFixed(1)} per second`;

export const outcomeOf = (v: Pick<Verification, "passed" | "unclear">) =>
  v.passed ? "PASSED" : v.unclear ? "OUTCOME UNCLEAR" : "FAILED";

/** Tests or checks started through the terminal, recognised by the command and its output. */
export function verificationOf(
  command: string,
  coloured: string,
): Omit<Verification, "op" | "at"> | undefined {
  // "ESC[32m24 passed": the m is a letter, so the number would not begin a word
  const output = stripAnsi(coloured);
  // `npm run test:db:bootstrap` prepares a test run, it is none
  const tests =
    /\b(jest|vitest|mocha|pytest|phpunit|rspec|playwright test|go test|cargo test|(npm|pnpm|yarn|bun)( run)? test(?!\S*:(db|seed|setup|migrat|bootstrap|prepare|clean|reset|teardown|down|up)\b)\S*)\b/.test(
      command,
    );
  const checks =
    !tests &&
    /\b(tsc|eslint|ruff|mypy|clippy|go vet|(npm|pnpm|yarn|bun) run (build|lint|typecheck|type-check|check)\S*)\b/.test(
      command,
    );
  if (!tests && !checks) return undefined;
  if (/NOT finished|moved this command to the background/.test(output))
    return undefined; // nothing is known about the outcome
  const failed =
    /\b[1-9]\d* (failed|failing|errors?)\b|\bFAIL(ED)?\b|exit(ed with)? code [1-9]|error TS\d/i.test(
      output,
    );
  const passed = tests
    ? /\b[1-9]\d* (passed|passing)\b|^ok\s/im.test(output) && !failed
    : !failed;
  const results = output
    .split("\n")
    .filter((l) => /\b\d+ (passed|failed|passing|failing|errors?)\b/i.test(l));
  const shown =
    // Jest and Vitest count the files first; the tests say more
    results.find((l) => /^\s*Tests\b/.test(l)) ??
    results[0] ??
    (passed
      ? "no errors reported"
      : failed
        ? "failed, without a line that counts the results"
        : "the output does not say how it ended");
  return {
    kind: tests ? "tests" : "checks",
    label: command,
    passed,
    ...(!passed && !failed ? { unclear: true } : {}),
    summary: shown.trim(),
  };
}

export function lastChangeAt(t: TaskLedger): number {
  return Math.max(
    0,
    ...t.changes.filter((c) => c.state === "applied").map((c) => c.at),
  );
}

/** Verifications of the files as they are now: the ones since the last applied change. */
export function currentVerifications(t: TaskLedger): Verification[] {
  const since = lastChangeAt(t);
  return t.verifications.filter((v) => v.at >= since && !v.stale);
}

export interface CriterionState extends Criterion {
  met: boolean;
  evidence?: string;
}

export function criteriaState(t: TaskLedger): CriterionState[] {
  const applied = t.changes.filter(
    (c) => c.state === "applied" && c.found?.onDisk !== false,
  );
  const files = [...new Set(applied.flatMap((c) => c.files))];
  const checks = currentVerifications(t);
  const last = (kind: Verification["kind"]) =>
    checks.filter((v) => v.kind === kind).at(-1);
  return t.criteria.map((c) => {
    switch (c.kind) {
      case "change":
        return {
          ...c,
          met: files.length > 0,
          evidence: files.length
            ? `changed ${files.slice(0, 4).join(", ")}`
            : undefined,
        };
      case "test-change": {
        const tests = files.filter(isTestFile);
        return {
          ...c,
          met: tests.length > 0,
          evidence: tests.length
            ? `changed ${tests.slice(0, 3).join(", ")}`
            : undefined,
        };
      }
      case "tests-run":
      case "tests-pass": {
        const v = last("tests");
        return {
          ...c,
          met:
            !!v && applied.length > 0 && (c.kind === "tests-run" || v.passed),
          evidence: v && `${outcomeOf(v)}: ${v.summary}`,
        };
      }
      case "checks-pass": {
        const v = last("checks");
        return { ...c, met: !!v?.passed, evidence: v?.summary };
      }
    }
  });
}

const CHANGES =
  /^(add|create|write|edit|implement|change|fix|update|refactor|remove|rename|replace|delete|extract|move|adjust|modify|correct|insert|migrate|port|convert|split|introduce|document|rework|wire)$/;
const LOOKS =
  /^(read|find|inspect|look|search|check|understand|locate|review|trace|analy[sz]e|identify|determine|investigate|explore|study)$/;

/** What has to happen for a step to be done, from its first word. */
export function needOf(text: string): LedgerStep["needs"] {
  const lead =
    /^\W*(?:\d+[.)]\s*)?([a-z]+)/.exec(text.toLowerCase())?.[1] ?? "";
  if (CHANGES.test(lead)) return "edit";
  if (
    /^(run|rerun|execute)$/.test(lead) &&
    /\b(tests?|specs?|suites?|checks?|lint|build|type-?check)/i.test(text)
  )
    return "run";
  return LOOKS.test(lead) ? "lookup" : undefined;
}

/**
 * Why a plan step cannot count as done yet, judged by what was executed: a step that changes
 * something needs an edit, one that runs something needs a run, one that looks something up needs a
 * lookup. Steps that are none of these are taken at their word. An edit that waits for the user's
 * decision counts here; whether the task is completed is decided from the applied ones.
 */
export function stepProblem(t: TaskLedger, text: string): string | undefined {
  const need = needOf(text);
  // what was done for an earlier part shows nothing for this one
  const since = currentPart(t)?.startedAt ?? 0;
  const ok = t.ops.filter((o) => o.status === "ok" && o.at >= since);
  if (need === "edit") {
    const changed =
      t.changes.some(
        (c) =>
          (c.state === "applied" || c.state === "pending") && c.at >= since,
      ) ||
      // commands and other tools can change files, too; running tests is not a change
      ok.some(
        (o) =>
          o.effect &&
          o.tool !== BuiltInToolNames.RunTests &&
          o.tool !== BuiltInToolNames.RunChecks,
      );
    return changed ? undefined : "no edit was applied";
  }
  if (need === "run")
    return currentVerifications(t).some((v) => v.at >= since)
      ? undefined
      : "nothing was run since the last change";
  if (need === "lookup" && ok.length === 0 && t.changes.length === 0)
    return "nothing was looked up";
  return undefined;
}

/** What was found in the files an edit changed. Returns whether that is news. */
export function recordInspection(
  t: TaskLedger,
  op: string,
  found: NonNullable<LedgerChange["found"]>,
  now: number,
): boolean {
  const change = t.changes.find((c) => c.op === op);
  if (!change || JSON.stringify(change.found) === JSON.stringify(found))
    return false;
  change.found = found;
  touch(t, now);
  return true;
}

/** Files of applied edits that are not on disk: unsaved in the editor, or gone. */
export function notOnDisk(t: TaskLedger): {
  unsaved: string[];
  gone: string[];
} {
  const files = (gone: boolean) => [
    ...new Set(
      t.changes
        .filter(
          (c) =>
            c.state === "applied" &&
            c.found?.onDisk === false &&
            !!c.found.gone === gone,
        )
        .flatMap((c) => c.files),
    ),
  ];
  return { unsaved: files(false), gone: files(true) };
}

export function addCommits(
  t: TaskLedger,
  commits: LedgerCommit[],
  now: number,
) {
  for (const c of commits) {
    const known = t.commits.find((x) => x.hash === c.hash);
    if (known) {
      if (c.files.length > 0) known.files = c.files.slice(0, 20);
      continue;
    }
    t.commits.push({
      hash: c.hash,
      subject: line(c.subject, 120),
      files: c.files.slice(0, 20),
    });
  }
  t.commits.splice(0, t.commits.length - MAX.commits);
  touch(t, now);
}

/** The questions that are open now; answered ones are left out by the caller. */
export function setUnknowns(t: TaskLedger, texts: string[], now: number) {
  // a question that was not asked before is worth a few more lookups
  const fresh = texts.some(
    (x) =>
      line(x).length > 8 &&
      !t.findings.some(
        (f) => f.kind === "unknown" && similarity(f.text, line(x)) >= 0.6,
      ),
  );
  if (fresh) t.extraLookups += LOOKUPS_PER_QUESTION;
  t.findings = [
    ...t.findings.filter((f) => f.kind !== "unknown"),
    ...texts
      .map((x) => line(x))
      .filter(Boolean)
      .slice(0, 8)
      .map((text) => ({ kind: "unknown" as const, text })),
  ];
  touch(t, now);
}

/** Commits in the output of a Git tool, with the files of the one that was shown. */
export function commitsIn(tool: string, content: string): LedgerCommit[] {
  const lines = content.split("\n");
  if (tool === "git_show") {
    const head = lines.findIndex((l) => /^commit [0-9a-f]{7,}/.test(l));
    if (head < 0) return [];
    const hash = lines[head].split(" ")[1].slice(0, 10);
    const subject = /^subject: (.*)$/m.exec(content)?.[1] ?? "";
    const files = lines
      .map(
        (l) =>
          /^  [A-Z] (?:(?:\+\d+ -\d+|binary) )?(?:.* -> )?(.+?)(?: \[.*\])?$/.exec(
            l,
          )?.[1],
      )
      .filter((f): f is string => !!f);
    return [{ hash, subject, files }];
  }
  if (tool !== "git_search_commits" && tool !== "git_file_history") return [];
  return lines
    .map((l) => /^([0-9a-f]{10}) \S+ [^|]*\| (.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => !!m)
    .slice(0, 5)
    .map((m) => ({ hash: m[1], subject: m[2], files: [] }));
}

/**
 * How tests are written here, from one that was read: its blocks and what it imports. Names only,
 * and nothing is assumed about the framework.
 */
export function testConvention(
  path: string,
  content: string,
): string | undefined {
  const blocks = new Map<string, number>();
  const modules = new Set<string>();
  for (const raw of content.split("\n")) {
    const l = raw.replace(/^\s*\d+\| ?/, "");
    const from =
      /^import\b.*?["']([^"']+)["']/.exec(l) ??
      /\brequire\(["']([^"']+)["']\)/.exec(l) ??
      /^from (\S+) import\b/.exec(l);
    if (from) modules.add(from[1]);
    // calls that open a block and are given a title or a function, `def test_…`, `func Test…`
    const block =
      /^\s*(?:await\s+)?([A-Za-z_]\w*(?:\.\w+)*)\s*\(\s*(?:["'`]|(?:async\s*)?\()/.exec(
        l,
      ) ??
      /^\s*([A-Za-z_][\w.]*)\s+["'].*\sdo\s*$/.exec(l) ??
      /^\s*(?:async\s+)?def (test)_/.exec(l) ??
      /^func (Test)[A-Z_]/.exec(l);
    if (
      block &&
      !/^(if|for|while|switch|catch|return|with|elif)$/.test(block[1]) &&
      /(=>\s*\{?|\{|:|\sdo)\s*$/.test(l)
    )
      blocks.set(block[1], (blocks.get(block[1]) ?? 0) + 1);
  }
  if (blocks.size === 0) return undefined;
  const names = [...blocks]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([n]) => n);
  return `Tests like ${path} use ${names.join(", ")}${modules.size ? `; imports ${[...modules].slice(0, 6).join(", ")}` : ""}`;
}

export function addCriteria(t: TaskLedger, texts: string[], now: number) {
  for (const raw of texts) {
    const text = line(raw, 160);
    if (!text) continue;
    const kind = criterionKind(text);
    if (t.criteria.some((c) => c.text === text)) continue;
    // the default for the same thing is replaced by the more specific wording
    t.criteria = t.criteria.filter(
      (c) =>
        !(
          c.kind === kind &&
          defaultCriteria(t.request).some((d) => d.text === c.text)
        ),
    );
    t.criteria.push({ text, kind });
  }
  t.criteria.splice(0, t.criteria.length - 12);
  touch(t, now);
}

/** Findings the model reports. Returns a refusal for a disproved idea brought back as is. */
export function addFinding(
  t: TaskLedger,
  finding: Finding,
  now: number,
): string | undefined {
  const text = line(finding.text);
  if (!text) return undefined;
  const refs = refsFor(t, `${finding.text} ${finding.evidence ?? ""}`);
  const same = t.findings.find(
    (f) => f.kind === finding.kind && similarity(f.text, text) >= 0.6,
  );
  if (finding.kind === "hypothesis") {
    let state = finding.state ?? "unconfirmed";
    // saying it again, or more firmly, does not make it so
    if (
      (state === "confirmed" || state === "supported") &&
      !finding.evidence &&
      !same?.evidence &&
      refs.length === 0
    )
      state = "unconfirmed";
    if (
      same?.state === "disproved" &&
      state !== "disproved" &&
      state !== "superseded" &&
      (!finding.evidence || finding.evidence === same.evidence)
    ) {
      return `Already disproved: "${same.text}"${same.evidence ? ` (${same.evidence})` : ""}. Only new evidence reopens it; pass it as evidence, or follow another explanation.`;
    }
    if (same && same.state !== state) progressed(t, now);
    if (same) t.findings.splice(t.findings.indexOf(same), 1);
    else progressed(t, now);
    t.findings.push({
      id: same?.id ?? `F${++t.lastFinding}`,
      kind: "hypothesis",
      text,
      state,
      evidence: finding.evidence ? line(finding.evidence, 200) : same?.evidence,
      refs: refs.length ? refs : same?.refs,
      ...ofPart(t),
    });
  } else if (!same) {
    t.findings.push({
      id: `F${++t.lastFinding}`,
      kind: finding.kind,
      text,
      refs,
      ...ofPart(t),
    });
    progressed(t, now);
  } else if (refs.length > 0) {
    same.refs = refs;
    same.stale = undefined;
  }
  archiveFindings(t);
  touch(t, now);
  return undefined;
}

/** What is out of date or was ruled out goes first, then the oldest; decisions stay longest. */
function archiveFindings(t: TaskLedger) {
  while (t.findings.length > MAX.findings) {
    const at = [
      (f: Finding) => f.state === "superseded" || !!f.stale,
      (f: Finding) => f.kind === "fact" || f.kind === "hypothesis",
      () => true,
    ]
      .map((test) => t.findings.findIndex(test))
      .find((i) => i >= 0)!;
    t.archive.push(...t.findings.splice(at, 1));
  }
  t.archive.splice(0, t.archive.length - MAX.archive);
}

/** Findings by id or by words, archived ones included. */
export function findFindings(t: TaskLedger, query: string): Finding[] {
  const all = [...t.findings, ...t.archive];
  const ids = new Set(query.toUpperCase().match(/\bF\d+\b/g) ?? []);
  if (ids.size > 0) return all.filter((f) => f.id && ids.has(f.id));
  const words = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 2);
  if (words.length === 0) return all;
  return all
    .map((f) => ({
      f,
      n: words.filter((w) => f.text.toLowerCase().includes(w)).length,
    }))
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n)
    .map((x) => x.f);
}

export const showFinding = (f: Finding) =>
  `- ${f.id ? `${f.id} ` : ""}[${f.kind === "fact" || f.kind === "hypothesis" ? standing(f) : f.kind}] ${f.text}`;

/** What a result shows of a file, added to what is known about it. */
export function recordReview(
  t: TaskLedger,
  seen: SeenFile,
  wanted: string[],
  now: number,
): FileReview {
  const at = t.reviews.findIndex((r) => samePath(r.path, seen.path));
  const known = at >= 0 ? t.reviews.splice(at, 1)[0] : undefined;
  const next = reviewed(
    known,
    seen,
    known?.id ?? `FR${++t.lastReview}`,
    now,
    wanted,
  );
  t.reviews.push(next);
  t.reviews.splice(0, t.reviews.length - MAX.reviews);
  touch(t, now);
  return next;
}

export const reviewOf = (t: TaskLedger, path: string) =>
  t.reviews.find((r) => samePath(r.path, path));

/** A review with what was concluded from the file. */
export function showReview(t: TaskLedger, r: FileReview, long = false): string {
  const refs = new Set(r.read.map((x) => x.ref));
  const name = r.path.split("/").pop()!;
  const about = t.findings.filter(
    (f) =>
      f.kind !== "unknown" &&
      f.state !== "disproved" &&
      (f.refs?.some((x) => refs.has(x)) || f.text.includes(name)),
  );
  return renderReview(
    r,
    about
      .slice(long ? -6 : -2)
      .map((f) => `${f.id ?? f.kind}: ${clip(f.text, long ? 200 : 100)}`),
    long,
  );
}

/**
 * The results a statement rests on: the ids it names, else the reads of the files it names. Only
 * results that are there and still hold.
 */
function refsFor(t: TaskLedger, text: string): string[] {
  const current = t.ops.filter((o) => o.ref && o.status === "ok" && !o.stale);
  const named = new Set(text.match(/\bE\d+\b/g) ?? []);
  const byId = current.filter((o) => named.has(o.ref!));
  const found = byId.length
    ? byId
    : current.filter(
        (o) =>
          /\.\w+$/.test(o.target) &&
          text.includes(o.target.split("/").pop()!) &&
          /^(read_|file_outline)/.test(o.tool),
      );
  return found.slice(-4).map((o) => o.ref!);
}

/** Brings the steps in line with the plan. A step that became done takes its evidence along. */
export function syncPlan(t: TaskLedger, plan: PlanStep[], now: number) {
  const before = new Map(t.steps.map((s) => [s.text, s]));
  const states: Record<PlanStep["status"], LedgerStepState> = {
    pending: "pending",
    in_progress: "in_progress",
    done: "completed",
    blocked: "blocked",
  };
  const doneBefore = Math.max(
    0,
    ...t.steps.flatMap((s) => (s.state === "completed" ? [1] : [])),
  );
  const next: LedgerStep[] = plan.map((p) => {
    const known = before.get(p.text);
    before.delete(p.text);
    const state =
      p.status === "done" && known?.state === "needs_verification"
        ? known.state
        : states[p.status];
    const now =
      state === "completed" && known?.state !== "completed"
        ? evidenceNow(t)
        : undefined;
    return {
      text: p.text,
      state,
      evidence: now?.map((e) => e.text) ?? known?.evidence ?? [],
      refs: now?.flatMap((e) => e.ref ?? []) ?? known?.refs,
      needs: needOf(p.text),
      note: state === "needs_verification" ? known?.note : p.note,
    };
  });
  // steps the new plan no longer has are kept as history, once there was something to them
  for (const old of before.values()) {
    if (old.state === "superseded" || (doneBefore && old.state === "completed"))
      next.push({
        ...old,
        state: old.state === "completed" ? "completed" : "superseded",
      });
    else if (old.state !== "pending")
      next.push({ ...old, state: "superseded" });
  }
  t.steps = next.slice(0, MAX.steps);
  const blocked = plan.find((p) => p.status === "blocked");
  // one of several tasks steps aside instead (see setAside)
  t.blocker =
    blocked && !itemized(t)
      ? line(`${blocked.text}: ${blocked.note ?? ""}`)
      : undefined;
  touch(t, now);
}

/** What was achieved last, as the evidence of a step that is reported done now. */
function evidenceNow(t: TaskLedger): { text: string; ref?: string }[] {
  const used = new Set(t.steps.flatMap((s) => s.evidence));
  const items = [
    ...t.changes
      .filter((c) => c.state === "applied")
      .map((c) => ({
        at: c.at,
        text: `${c.tool} ${c.files.join(", ")}`,
        ref: undefined as string | undefined,
      })),
    ...t.verifications.map((v) => ({
      at: v.at,
      text: `${v.label}: ${outcomeOf(v).toLowerCase()}`,
      ref: undefined,
    })),
    ...t.ops
      .filter((o) => o.status === "ok")
      .map((o) => ({ at: o.at, text: o.summary, ref: o.ref })),
  ]
    .sort((a, b) => b.at - a.at)
    .map((x) => ({ text: clip(x.text, 120), ref: x.ref }));
  const fresh = items.filter((x) => !used.has(x.text));
  return (fresh.length ? fresh : items).slice(0, MAX.evidence);
}

// ------------------------------------------------------------------- progress

export type Stage =
  "inspect" | "decide" | "implement" | "verify" | "report" | "blocked";

const readFiles = (t: TaskLedger) =>
  t.ops
    .filter((o) => o.status === "ok" && /^(read_|file_outline)/.test(o.tool))
    .map((o) => o.target)
    .filter(Boolean);

/**
 * Enough is known to make the change: for a test, a test to follow and the code or setup it is
 * about; otherwise code that was located and read. It does not mean everything is known.
 */
export function readyToImplement(t: TaskLedger): boolean {
  if (!t.implementation) return false;
  const read = [...new Set(readFiles(t))];
  const tests = read.filter(isSpec);
  const code = read.filter((f) => !isTestFile(f));
  if (isTestTask(t.request) || isTestTask(t.deliverable))
    return tests.length >= 1 && read.length >= 2;
  return code.length >= 1 && t.ops.filter((o) => o.novel).length >= 3;
}

export function stageOf(all: TaskLedger): Stage {
  const t = itemized(all) ? partView(all) : all;
  if (t.blocker) return "blocked";
  const state = criteriaState(t);
  // what the whole task is measured by can be met by its first part
  if (
    t.implementation &&
    currentPart(t) &&
    t.changes.some((c) => c.state === "applied")
  )
    return "implement";
  if (t.implementation && state.length > 0 && state.every((c) => c.met))
    return "report";
  if (t.changes.some((c) => c.state === "applied")) {
    return state.some((c) => !c.met && /change/.test(c.kind))
      ? "implement"
      : "verify";
  }
  return readyToImplement(t) ? "decide" : "inspect";
}

function sinceReady(all: TaskLedger): LedgerOp[] {
  const t = partView(all);
  if (!readyToImplement(t) || t.changes.some((c) => c.state === "applied"))
    return [];
  const probe: TaskLedger = { ...t, ops: [] };
  for (const [i, op] of t.ops.entries()) {
    probe.ops = [...probe.ops, op];
    if (readyToImplement(probe)) return t.ops.slice(i + 1);
  }
  return [];
}

/** Reading source that was not read yet is work on the task; searching and listing may be drifting. */
const READING = /^(read_|file_outline)/;

/** Searches, lists and history looked at since there was enough to start changing something. */
export const investigationsSinceReady = (t: TaskLedger): number =>
  sinceReady(t).filter((o) => !READING.test(o.tool)).length;

/** Looking on this long after there was enough to start needs a question that is still open. */
const LOOKUPS_AFTER_READY = { test: 10, other: 14 };
/**
 * With reading. How much a change takes cannot be told from the number of files read, so this only
 * ends a run through the whole repository. What was read already never counts: it is answered from
 * what is known.
 */
const ALL_AFTER_READY = 40;
const LOOKUPS_PER_QUESTION = 4;

/** Why nothing more should be looked up before the change is made, or undefined. */
export function lookupProblem(t: TaskLedger, tool: string): string | undefined {
  const about = partView(t);
  const allowed =
    LOOKUPS_AFTER_READY[
      isTestTask(about.request) || isTestTask(about.deliverable)
        ? "test"
        : "other"
    ] + t.extraLookups;
  const all = sinceReady(t).length;
  const looked = investigationsSinceReady(t);
  const tooMany = all >= ALL_AFTER_READY + t.extraLookups;
  if (!tooMany && (READING.test(tool) || looked < allowed)) return undefined;
  const n = tooMany ? all : looked;
  return `Not run: ${n} lookups were made since there was enough to start, and nothing was changed yet.${tooMany ? "" : " Files can still be read."} ${nextStep(t)} If one specific thing is missing, name it with save_task_state unknowns=["…"] and go on looking for that; if something stops you, tell the user what.`;
}

export function nextStep(t: TaskLedger): string {
  if (itemized(t)) return nextOfItems(t);
  if (t.blocker) return `Blocked: ${t.blocker}. Tell the user what is needed.`;
  const part = currentPart(t);
  const doubt = t.parts?.flatMap((p) => partDoubt(t, p) ?? [])[0];
  if (!part && doubt) return `${doubt}: repair that and run the check again.`;
  if (part && t.steps.length === 0)
    return `Plan ${part.id} "${clip(part.title, 100)}": update_plan steps=[…] for this part only, then do them.`;
  const doubtful = t.steps.find((s) => s.state === "needs_verification");
  if (doubtful && t.changes.some((c) => c.state === "applied"))
    return `"${clip(doubtful.text, 90)}" is not settled: ${doubtful.note}. Fix that and run it again.`;
  const step =
    t.steps.find((s) => s.state === "in_progress" || s.state === "pending") ??
    (t.intention ? { text: t.intention } : undefined);
  const read = [...new Set(readFiles(t))];
  const testFile = read.filter(isSpec).at(-1);
  const changed = [
    ...new Set(
      t.changes.filter((c) => c.state === "applied").flatMap((c) => c.files),
    ),
  ];
  switch (stageOf(t)) {
    case "inspect":
      return step
        ? step.text
        : t.implementation
          ? "Find and read only the code this change touches."
          : "Answer with what is known, or look up the one thing that is missing.";
    case "decide":
      return step &&
        /\b(add|create|write|edit|implement|change|fix|update)\b/i.test(
          step.text,
        )
        ? step.text
        : isTestTask(t.request) && testFile
          ? `Write the test now, following ${testFile}.`
          : "Make the change now.";
    case "implement":
      return (
        step?.text ??
        ((part && partHint(t, part).trim()) || "Finish the change.")
      );
    case "verify": {
      const open = criteriaState(t).find((c) => !c.met);
      const specs = changed.filter(isSpec);
      const tests = specs.length ? specs : changed.filter(isTestFile);
      if (open && /^tests/.test(open.kind))
        return `Run the affected test${tests.length ? `: run_tests files=${JSON.stringify(tests.slice(0, 3))}` : ""}.`;
      return open
        ? `Still open: ${open.text}.`
        : (step?.text ?? "Check the diff.");
    }
    default:
      return "Report what changed, what was run and its real result.";
  }
}

/** With several tasks: what is next in the one under way, or what is left when none is. */
function nextOfItems(t: TaskLedger): string {
  const p = currentPart(t);
  if (p) return nextForItem(t, p, !!p.noRun || testsUnwanted(t));
  const questions = questionsDue(t);
  if (questions.length > 0)
    return `Ask the user with ask_user: ${questions.map((q) => `${q.id}: ${q.question}`).join("; ")}`;
  const again = testsUnwanted(t) ? [] : lastRunDue(t);
  const report = `Report to the user by these groups and name every task${
    outcome(t).some((g) => !/^(?:Completed and|Nothing|Left out)/.test(g.title))
      ? "; do not say that all is done"
      : ""
  }:\n${renderOutcome(t).join("\n")}`;
  return again.length > 0 && !t.finalRun
    ? `Run the tests of all tasks once more together, the files have changed since: run_tests files=${JSON.stringify(again.slice(0, 20))}. After that: ${report}`
    : report;
}

/** Whether the task is done, decided from what happened. `open` says what is missing. */
export function completion(t: TaskLedger): { done: boolean; open: string[] } {
  const open: string[] = [];
  if (t.implementation) {
    for (const c of criteriaState(t)) if (!c.met) open.push(c.text);
    for (const s of t.steps)
      if (
        s.state === "pending" ||
        s.state === "in_progress" ||
        s.state === "needs_verification"
      )
        open.push(s.text);
  }
  if (t.implementation) open.push(...openParts(t));
  const { unsaved, gone } = notOnDisk(t);
  if (unsaved.length > 0) open.push(`save ${unsaved.join(", ")}`);
  if (gone.length > 0) open.push(`${gone.join(", ")} no longer on disk`);
  for (const c of t.changes.filter((x) => x.state === "pending"))
    open.push(`review the edit of ${c.files.join(", ")}`);
  if (t.blocker) open.push(`blocked: ${t.blocker}`);
  return { done: open.length === 0, open };
}

// ------------------------------------------------------------------ rendering

export const TASK_BRIEF_HEADER =
  "TASK STATE (kept by the extension from what was executed)";

function knownLines(
  t: TaskLedger,
  max: number,
  /** Files that are listed on their own. */
  without: string[] = [],
): string[] {
  const ok = t.ops.filter(
    (o) =>
      o.status === "ok" &&
      !o.stale &&
      !(/^read_/.test(o.tool) && without.some((p) => samePath(p, o.target))),
  );
  const id = (o: LedgerOp) => (o.ref ? `${o.ref} ` : "");
  // several reads of one file are one line, at the place of the last one
  const lines = new Map<string, string>();
  const ranges = new Map<string, string[]>();
  for (const o of ok) {
    const m = /^(\S+) lines (\d+-\d+)/.exec(o.summary);
    if (m && /^read_file/.test(o.tool)) {
      const all = [...(ranges.get(m[1]) ?? []), m[2]];
      ranges.set(m[1], all);
      lines.delete(m[1]);
      lines.set(
        m[1],
        `${id(o)}read ${m[1]} lines ${[...new Set(all)].slice(-5).join(", ")}`,
      );
    } else
      lines.set(
        o.key,
        `${id(o)}${o.unchecked ? "(not checked since the restart) " : ""}${o.tool}: ${o.summary}${o.partial ? " (shown in part)" : ""}`,
      );
  }
  return [...lines.values()].slice(-max).map((l) => `- ${clip(l, 170)}`);
}

/** How far a statement can be relied on, in the words the model gets to see. */
function standing(f: Finding): string {
  if (f.stale) return `check again, ${f.stale}`;
  const by = f.refs?.length
    ? `from ${f.refs.join(", ")}`
    : f.evidence
      ? "with a stated reason"
      : "nothing shows it yet";
  return f.kind === "hypothesis" ? `${f.state}, ${by}` : by;
}

interface Section {
  title?: string;
  lines: string[];
  /** The first to be shortened has the highest number; 0 is never touched. */
  rank: number;
  /** So many of its lines stay, the last ones. */
  keep: number;
}

export interface BriefOptions {
  /** Leave out what the request shows anyway: the results that are in it in full. */
  short?: boolean;
  /** Results that are not (or not in full) in the conversation any more. */
  hidden?: string[];
  /** Results that are in the conversation; without it none is taken to be. */
  present?: ReadonlySet<string>;
  /** Tokens the whole block may take. */
  limit?: number;
  /** Correction of the estimate. */
  factor?: number;
  /** Show what is known about files whose text is not in the conversation. */
  reviews?: boolean;
}

/**
 * What the model needs for its next decision. `full` is for the first request after a task was
 * taken up again, or when the user's words are not in the conversation any more; otherwise it is
 * short, because it goes with every step. What does not fit the limit is left out from the least
 * important end, and it is said where it can be had.
 */
/** E1, E2, E3, E5 as "E1-E3 E5". */
function span(refs: string[]): string {
  const n = refs.map((r) => Number(r.slice(1))).sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < n.length; i++) {
    const from = n[i];
    while (n[i + 1] === n[i] + 1) i++;
    out.push(n[i] === from ? `E${from}` : `E${from}-E${n[i]}`);
  }
  return out.join(" ");
}

export function renderBrief(
  t: TaskLedger,
  full = false,
  options: BriefOptions = {},
): string {
  const { hidden = [], limit = Infinity, factor = 1 } = options;
  const out: Section[] = [];
  const always = (...lines: string[]) =>
    out.push({ lines, rank: 0, keep: lines.length });
  const list = (rank: number, keep: number, title: string, lines: string[]) => {
    if (lines.length > 0) out.push({ title, lines, rank, keep });
  };
  const items = itemized(t);
  const now = items ? currentPart(t) : undefined;
  // of a list only what belongs to the task under way
  const about = now ? partView(t, now) : items ? { ...t, ops: [] } : t;
  always(TASK_BRIEF_HEADER);
  if (items) {
    always(...renderPlan(t));
    if (now) always(...renderNow(t, now));
  } else if (full) {
    always(`Task: ${clip(t.request, MAX.shown)}`);
    for (const f of t.followUps.slice(-3)) always(`Later request: ${f}`);
  } else {
    always(`Goal: ${clip(t.deliverable, 160)}`);
  }
  const criteria = criteriaState(t);
  if (criteria.length > 0 && !items)
    always(
      `Done when: ${criteria.map((c) => `[${c.met ? "x" : " "}] ${c.text}`).join("; ")}`,
    );
  const [partsTitle, ...parts] = items ? [] : renderParts(t);
  // the oldest go first when there is no room; the one under way and what comes never do
  if (partsTitle)
    list(
      1,
      Math.min(
        parts.length,
        t.parts!.filter((p) => p.state !== "done").length + 2,
      ),
      partsTitle,
      parts,
    );
  const steps = t.steps.filter((s) => s.state !== "superseded");
  if (full && steps.length > 0) {
    list(
      7,
      steps.length > 8 ? 8 : steps.length,
      "Plan (update it with update_plan, do not recreate it):",
      steps.map(
        (s, i) =>
          `${i + 1}. [${s.state}] ${clip(s.text, 110)}${s.note ? ` (${clip(s.note, 100)})` : s.evidence[0] ? ` (${clip(s.evidence[0], 80)})` : ""}`,
      ),
    );
  } else if (steps.length > 0) {
    const done = steps.filter((s) => s.state === "completed");
    const doubt = steps.filter((s) => s.state === "needs_verification");
    const step = steps.find((s) => s.state === "in_progress");
    always(
      `Steps${now ? ` of ${now.id}` : ""}: ${done.length} of ${steps.length} done${step ? `; now: ${clip(step.text, 90)}` : ""}${doubt.length ? `; in doubt again: ${doubt.map((s) => `${clip(s.text, 70)} (${clip(s.note ?? "", 80)})`).join("; ")}` : ""}`,
    );
  }
  const by = (state: LedgerChange["state"]) => [
    ...new Set(
      about.changes.filter((c) => c.state === state).flatMap((c) => c.files),
    ),
  ];
  const applied = by("applied").map((f) => {
    const found = about.changes.filter(
      (c) => c.state === "applied" && c.found && c.files.includes(f),
    );
    const n = (k: "added" | "removed") =>
      found.reduce((sum, c) => sum + c.found![k], 0);
    return found.length > 0 && n("added") + n("removed") > 0
      ? `${f} (+${n("added")} -${n("removed")})`
      : f;
  });
  const { unsaved, gone } = notOnDisk(t);
  // all tasks have ended: what is left to do is to say so
  const over = items && !now;
  if (gone.length > 0)
    always(`NOT ON DISK: ${gone.join(", ")}, although the edit was accepted.`);
  if (unsaved.length > 0)
    always(
      `NOT SAVED: ${unsaved.join(", ")}. Only the editor has the change; tests and other programs do not see it. Ask the user to save.`,
    );
  if (
    items ? !!now && applied.length > 0 : t.implementation || applied.length > 0
  )
    always(
      `Files changed${now ? ` for ${now.id}` : ""}: ${applied.slice(0, 12).join(", ") || "none yet"}${applied.length > 12 ? `, and ${applied.length - 12} more` : ""}`,
    );
  if (applied.length > 0 && (now || !items)) {
    const v = currentVerifications(about).at(-1);
    always(
      v
        ? `Verified since the last change: ${clip(v.label, 160)}: ${outcomeOf(v)} (${v.summary})${v.ref ? ` [${v.ref}]` : ""}${v.unclear ? ". Read the end of its output before you say that it passed." : ""}`
        : "Verified since the last change: nothing was run. Do not say that tests pass.",
    );
  }

  // what is known about files whose text the model does not have in front of it
  const ofNow = (path: string) =>
    !items ||
    (!!now &&
      (!!now.files?.some((f) => samePath(f.path, path)) ||
        about.ops.some((o) => samePath(o.target, path))));
  const reviews = !options.reviews
    ? []
    : t.reviews.filter(
        (r) =>
          ofNow(r.path) &&
          r.read.length > 0 &&
          !r.read.some((x) => options.present?.has(x.ref)) &&
          !applied.some((f) => samePath(f.split(" (")[0], r.path) && r.stale),
      );
  const known = knownLines(
    about,
    full ? 16 : 10,
    reviews.map((r) => r.path),
  );
  const inFull = (ref?: string) =>
    !!ref && !!options.present?.has(ref) && !hidden.includes(ref);
  const inView = about.ops.filter(
    (o) => o.status === "ok" && !o.stale && inFull(o.ref),
  );
  // the list repeats what stands above it, and the server has to process it with every step
  const listed =
    !options.short || full || inView.length === 0
      ? known
      : known.filter((l) => {
          const ref = /^- (E\d+)\b/.exec(l)?.[1];
          return !!ref && !inFull(ref);
        });
  if (listed.length < known.length)
    always(
      `Already looked up, and in this conversation: ${span(inView.map((o) => o.ref!))}. Look there before you read or search again.`,
    );
  list(
    4,
    2,
    full
      ? "Already found out (read a file again only for the lines you need now):"
      : "Already found out (do not look these up again):",
    listed,
  );
  list(
    3,
    2,
    "Files read, their text is not in this conversation any more (read_file with startLine/endLine gives the lines back):",
    reviews
      .slice(full ? -8 : -5)
      .map((r) => `- ${clip(showReview(t, r), 420)}`),
  );
  const unseen = hidden.filter((r) =>
    about.ops.some((o) => o.ref === r && o.status === "ok" && !o.stale),
  );
  if (unseen.length > 0)
    always(
      `Not in full in this conversation any more: ${unseen.slice(-12).join(", ")}. get_task_state evidence="${unseen.at(-1)}" gives one back without running it.`,
    );
  const old = about.ops.filter((o) => o.stale).slice(-3);
  list(
    8,
    0,
    "",
    old.length === 0
      ? []
      : [
          `Out of date: ${old.map((o) => `${o.ref ?? o.tool} ${clip(o.target || o.tool, 60)} (${clip(o.stale!, 60)})`).join("; ")}`,
        ],
  );
  const read = readFiles(t);
  list(
    9,
    1,
    "Commits looked at:",
    (listed.length < known.length ? [] : t.commits.slice(full ? -8 : -3)).map(
      (c) => {
        const touches = c.files.some((f) =>
          read.some(
            (r) => r === f || r.endsWith(`/${f}`) || f.endsWith(`/${r}`),
          ),
        );
        const files = c.files.length
          ? `: ${c.files.slice(0, 4).join(", ")}${c.files.length > 4 ? ", …" : ""}${read.length > 0 && !touches ? " (none of the files read so far)" : ""}`
          : "";
        return `- ${c.hash} ${clip(c.subject, 80)}${files}`;
      },
    ),
  );
  const unknowns = t.findings.filter((f) => f.kind === "unknown");
  if (unknowns.length > 0)
    always(
      `Still unknown: ${unknowns
        .slice(0, 4)
        .map((f) => clip(f.text, 120))
        .join("; ")}`,
    );
  const line = (f: Finding) =>
    `- ${f.id ? `${f.id} ` : ""}[${f.kind === "decision" || f.kind === "convention" ? f.kind : standing(f)}] ${clip(f.text, 180)}`;
  const holding = t.findings.filter(
    (f) =>
      f.kind !== "unknown" &&
      f.kind !== "failed-approach" &&
      f.state !== "disproved" &&
      f.state !== "superseded",
  );
  // decisions first go where they are the last to be left out
  // conventions and decisions hold for the whole project, a fact for the task it was found in
  const mine = now && new Set(findingsOf(t, now));
  const facts = holding.filter(
    (f) =>
      f.kind !== "decision" &&
      (!mine || f.kind === "convention" || mine.has(f)),
  );
  const decisions = holding.filter((f) => f.kind === "decision");
  const shownFacts = facts.slice(full ? -12 : -5);
  const findings: Section = {
    title: "Findings:",
    lines: [...shownFacts, ...decisions.slice(-6)].map(line),
    rank: 2,
    keep: Math.min(6, decisions.length) + Math.min(2, shownFacts.length),
  };
  if (findings.lines.length > 0) out.push(findings);
  const ruledOut = [
    ...t.findings
      .filter(
        (f) =>
          (!mine || mine.has(f)) &&
          (f.state === "disproved" || f.kind === "failed-approach"),
      )
      .map((f) => `${f.text}${f.evidence ? ` (${f.evidence})` : ""}`),
    ...(items ? [] : full ? t.failures : t.failures.slice(-2)),
  ];
  list(
    5,
    2,
    "Ruled out or failed:",
    ruledOut.slice(-6).map((r) => `- ${clip(r, 170)}`),
  );
  if (over) out.splice(0, out.length, ...out.filter((x) => x.rank === 0));
  const next = `Next: ${items ? nextStep(t) : clip(nextStep(t), 220)}`;

  const show = (s: Section) => [...(s.title ? [s.title] : []), ...s.lines];
  const count = (lines: string[]) =>
    estimateTokens(`${lines.join("\n")}\n`, factor);
  let used = count([...out.flatMap(show), next]);
  let left = 0;
  while (used > limit) {
    const s = out
      .filter((x) => x.rank > 0 && x.lines.length > x.keep)
      .sort((a, b) => b.rank - a.rank)[0];
    if (!s) break;
    used -= count([s.lines.shift()!]);
    if (s === findings) left++;
    if (s.lines.length === 0) out.splice(out.indexOf(s), 1);
  }
  const more =
    left + (facts.length - shownFacts.length) + (items ? 0 : t.archive.length);
  return [
    ...out.flatMap((s) => [
      ...show(s),
      ...(s === findings && more > 0
        ? [`(${more} more: get_task_state facts="words to look for")`]
        : []),
    ]),
    next,
  ].join("\n");
}

export function summaryOf(t: TaskLedger): TaskSummary {
  const steps = t.steps.filter((s) => s.state !== "superseded");
  const criteria = criteriaState(t);
  const parts = itemized(t) ? t.parts! : undefined;
  return {
    id: t.id,
    request: clip(t.request.replace(/\s+/g, " "), 300),
    status: t.status,
    updatedAt: t.updatedAt,
    ...(parts && { parts: parts.map((p) => p.id) }),
    done: parts
      ? parts.filter((p) => p.state === "done").length
      : steps.length
        ? steps.filter((s) => s.state === "completed").length
        : criteria.filter((c) => c.met).length,
    total: parts?.length ?? (steps.length || criteria.length),
    files: [
      ...new Set(
        t.changes.filter((c) => c.state === "applied").flatMap((c) => c.files),
      ),
    ].slice(0, 6),
  };
}

const seconds = (ms: number | undefined) =>
  ms === undefined ? "not reached" : `${Math.round(ms / 1000)}s`;

/** Counts and durations only. */
const calls = (n: number | undefined) =>
  n === undefined ? "" : ` (${n} calls)`;

export function renderMetrics(t: TaskLedger): string[] {
  const m = t.metrics;
  return [
    `Tool calls: ${m.toolCalls} (${m.unique} different, ${m.failed} failed)`,
    ...(renderCounts(m.calls) ? [renderCounts(m.calls)!] : []),
    `Repeats answered from known results: ${m.reused}; repeats refused: ${m.prevented}; file lines not read again: ${m.linesNotReread}`,
    `Results that became out of date: ${m.invalidated}; known calls made again for a reason: ${m.retries}; handed back after leaving the conversation: ${m.restored}`,
    `Requests to the model: ${m.requests}, largest ${m.maxTokens} tokens, latest ${m.lastTokens}; results shortened: ${m.condensed}; compactions: ${m.compactions}`,
    ...(m.answers
      ? [
          `Calls per answer: ${((m.callsAsked ?? 0) / m.answers).toFixed(1)} on average, ${m.mostCalls} at most; ${m.answersWithSeveral ?? 0} of ${m.answers} answers with calls had several`,
        ]
      : []),
    ...(m.start
      ? [
          `Read before the first step: ${m.start.refs.join(" ") || "nothing"} (${m.start.considered} files considered, ${m.start.ms} ms); asked for again by the model: ${t.ops.filter((o) => o.ref && m.start!.refs.includes(o.ref) && o.asked > 1).length}`,
        ]
      : []),
    `Left out of results before they were sent: about ${m.capped} tokens`,
    ...(m.promptTokens > 0
      ? [
          `Counted by the server: ${m.promptTokens} prompt tokens in all${m.cachedTokens > 0 ? `, ${m.cachedTokens} of them from its cache` : ""}${m.writtenTokens && m.writingMs ? `; written: ${m.writtenTokens} tokens, ${speed(m.writtenTokens, m.writingMs)}` : ""}`,
        ]
      : []),
    `Time: tools ${seconds(m.toolMs)}, model ${seconds(m.modelMs)}`,
    `Loops detected: ${m.loops}; longest run without progress: ${m.maxNoProgress} calls`,
    `First edit after: ${seconds(m.firstEditAt)}${calls(m.callsToEdit)}; verified after: ${seconds(m.verifiedAt)}${calls(m.callsToVerify)}`,
  ];
}

/** All that is known about how a task went, for a person: no source, no output, no prompts. */
export function renderTaskReport(t: TaskLedger): string {
  const clock = (at: number) => new Date(at).toISOString().slice(11, 19);
  const { open } = completion(t);
  return [
    `Task ${t.id} · ${t.status}`,
    `Goal: ${t.deliverable}`,
    ...criteriaState(t).map(
      (c) =>
        `[${c.met ? "x" : " "}] ${c.text}${c.evidence ? ` (${c.evidence})` : ""}`,
    ),
    ...(open.length ? [`Open: ${open.join("; ")}`] : []),
    ...(t.blocker ? [`Blocker: ${t.blocker}`] : []),
    ...(t.parts?.length
      ? [
          "",
          "Parts",
          ...t.parts.map((p) => {
            const doubt = p.state === "done" ? partDoubt(t, p) : undefined;
            return `- ${p.id} [${doubt ? `in doubt: ${doubt}` : p.text === undefined ? p.state : standingOf(t, p)}] ${p.title}${p.note ? `\n    ${p.note}` : ""}${p.blocker ? `\n    ${p.blocker.why}; needs ${p.blocker.needs ?? "-"}` : ""}${p.handoff ? `\n    ${showHandoff(p, true)}` : ""}`;
          }),
        ]
      : []),
    "",
    "Steps",
    ...(t.steps.length ? t.steps : [{ state: "-", text: "no plan" }]).map((s) =>
      [
        `- [${s.state}] ${s.text}`,
        "refs" in s && s.refs?.length ? ` · ${s.refs.join(", ")}` : "",
        "note" in s && s.note ? ` · ${s.note}` : "",
      ].join(""),
    ),
    "",
    "Findings",
    ...(t.findings.length
      ? t.findings.map(
          (f) =>
            `- ${f.id ? `${f.id} ` : ""}${f.kind} [${standing(f)}] ${f.text}`,
        )
      : ["- none recorded"]),
    ...(t.archive.length ? [`- and ${t.archive.length} archived`] : []),
    "",
    "Files",
    ...(t.reviews.length
      ? t.reviews.map((r) => `- ${showReview(t, r)}`)
      : ["- none read"]),
    "",
    "Calls (executed/asked, time)",
    ...t.ops.map(
      (o) =>
        `- ${o.ref ?? "-"} ${o.tool} ${clip(o.target, 80)}: ${o.runs ?? 1}/${o.asked}${o.ms !== undefined ? `, ${o.ms} ms` : ""}${o.status === "failed" ? ", failed" : ""}${o.head ? `, at ${o.head}` : ""}${o.stale ? `, out of date: ${o.stale}` : ""}`,
    ),
    "",
    "Events",
    ...(t.events.length
      ? t.events.map((e) => `- ${clock(e.at)} ${e.kind}: ${e.text}`)
      : ["- none"]),
    "",
    ...renderMetrics(t),
  ].join("\n");
}

// ------------------------------------------------------------------- loading

/** What a session's runtime state from before ledgers existed says about its task. */
export interface EarlierRuntime {
  sessionId: string;
  taskId: string;
  request: string;
  status: string;
  startedAt: number;
  updatedAt: number;
  plan?: PlanStep[];
  files: { path: string; read: boolean; modified: boolean }[];
  ops: { tool: string; status: string; digest: string; files: string[] }[];
  edits: { op: string; tool: string; files: string[]; decision: string }[];
  lastError?: { tool: string; message: string };
}

/** The ledger of an unfinished task that was started before tasks were recorded. */
export function ledgerFromRuntime(
  rt: EarlierRuntime,
  workspace: string,
): TaskLedger | undefined {
  const status = (
    {
      interrupted: "interrupted",
      failed: "failed",
      waiting: "waiting",
    } as const
  )[rt.status as "interrupted" | "failed" | "waiting"];
  if (!status || !rt.taskId || !rt.request) return undefined;
  const t = createLedger({
    id: `session-${rt.sessionId}`,
    workspace,
    sessionId: rt.sessionId,
    request: rt.request,
    now: rt.startedAt,
  });
  // an answered question that was left open is nothing to go on with
  if (!t.implementation && !rt.plan?.length) return undefined;
  for (const f of rt.files.filter((x) => x.read))
    recordOp(
      t,
      {
        key: `earlier:${f.path}`,
        tool: "read_file",
        target: f.path,
        status: "ok",
        summary: `${f.path} was read`,
        novel: true,
      },
      rt.updatedAt,
    );
  for (const e of rt.edits)
    if (e.decision === "accepted" || e.decision === "failed")
      recordChange(
        t,
        {
          op: e.op,
          tool: e.tool,
          files: e.files,
          state: e.decision === "accepted" ? "applied" : "failed",
        },
        rt.updatedAt,
      );
  if (rt.plan?.length) syncPlan(t, rt.plan, rt.updatedAt);
  if (rt.lastError)
    addFailure(t, `${rt.lastError.tool}: ${rt.lastError.message}`);
  // waiting for the user, with everything asked for in place: that was the end of it
  if (status === "waiting" && completion(t).done) return undefined;
  t.status = t.blocker ? "blocked" : status;
  t.updatedAt = rt.updatedAt;
  t.lastProgressAt = rt.updatedAt;
  return t;
}

/**
 * What a newer state of a task would lose of an older one, or undefined. The request, its criteria
 * and what was really done or went wrong do not disappear: a state without them is damaged.
 */
export function lostSince(
  before: TaskLedger,
  after: TaskLedger,
): string | undefined {
  if (before.id !== after.id) return "it is another task";
  if (!after.request.trim() || after.request !== before.request)
    return "the request is not the same";
  if (before.criteria.length > 0 && after.criteria.length === 0)
    return "the criteria are gone";
  const missing = <T>(a: T[], b: T[], key: (x: T) => string, max: number) => {
    const there = new Set(b.map(key));
    const gone = a.filter((x) => !there.has(key(x))).length;
    // the oldest leave when a list is full
    return gone > 0 && b.length < max;
  };
  if (missing(before.changes, after.changes, (c) => c.op, MAX.changes))
    return "changes are missing";
  const done = (l: TaskLedger) =>
    (l.parts ?? []).filter((p) => p.state === "done");
  if (missing(done(before), done(after), (p) => p.id, Infinity)) {
    // one of the user's list that is open again is still on the list
    const there = new Set((after.parts ?? []).map((p) => p.id));
    if (done(before).some((p) => p.text === undefined || !there.has(p.id)))
      return "finished parts are missing";
  }
  const listed = (l: TaskLedger) =>
    (l.parts ?? []).filter((p) => p.text !== undefined);
  if (missing(listed(before), listed(after), (p) => p.id, Infinity))
    return "tasks of the user are missing";
  if (missing(before.failures, after.failures, (f) => f, MAX.failures))
    return "failures are missing";
  if (missing(before.reviews, after.reviews, (r) => r.id, MAX.reviews))
    return "files that were read are missing";
  return undefined;
}

/** A ledger read from disk, or undefined when it is not one. Missing newer fields get defaults. */
export function readLedger(raw: unknown): TaskLedger | undefined {
  const t = raw as Partial<TaskLedger> | undefined;
  if (
    !t ||
    t.v !== 1 ||
    typeof t.id !== "string" ||
    typeof t.workspace !== "string" ||
    typeof t.request !== "string" ||
    typeof t.createdAt !== "number"
  )
    return undefined;
  const base = createLedger({
    id: t.id,
    workspace: t.workspace,
    sessionId: "",
    request: t.request,
    now: t.createdAt,
  });
  const list = <K extends keyof TaskLedger>(k: K) =>
    (Array.isArray(t[k]) ? t[k] : base[k]) as TaskLedger[K];
  return {
    ...base,
    ...t,
    v: 1,
    sessions: list("sessions"),
    followUps: list("followUps"),
    criteria: list("criteria"),
    steps: list("steps"),
    parts: Array.isArray(t.parts)
      ? t.parts.filter((p) => p && typeof p.id === "string" && !!p.title)
      : undefined,
    findings: list("findings"),
    archive: list("archive"),
    lastFinding: t.lastFinding ?? 0,
    reviews: list("reviews"),
    lastReview: t.lastReview ?? 0,
    commits: list("commits"),
    ops: list("ops"),
    changes: list("changes"),
    verifications: list("verifications"),
    lastRef: t.lastRef ?? 0,
    extraLookups: t.extraLookups ?? 0,
    failures: list("failures"),
    events: list("events"),
    metrics: { ...base.metrics, ...(t.metrics ?? {}) },
  };
}
