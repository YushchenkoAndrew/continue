import {
  ChatHistoryItem,
  ChatMessage,
  ContextItem,
  ContextItemWithId,
  ToolCallState,
} from "core";
import { CUSTOM_TOOL_GROUP, FILES_WRITTEN } from "core/tools/custom/types";
import { normalizeStatus } from "core/tools/memory/plan";
import { BuiltInToolNames as T } from "core/tools/builtIn";
import {
  renderChatMessage,
  renderContextItems,
} from "core/util/messageContent";
import {
  CallContext,
  EvidenceEntry,
  EvidenceRegistry,
  EvidenceVersion,
  normalizePathArg,
  operationKey,
  scopeOf,
  stillHolds,
  summarizeResult,
  versionKey,
  workspaceCounter,
} from "core/util/evidence";
import {
  detectLoop,
  FAILURE_LIMIT,
  failuresOf,
  GIVE_UP_LIMIT,
  idleTail,
  LoopFinding,
  OpTrace,
} from "core/util/loopControl";
import { excerpt, TaskTargets, taskTargets } from "core/util/relevance";
import { RuntimeState } from "core/util/runtimeState";
import {
  addCommits,
  addCriteria,
  addEvent,
  addFailure,
  addFinding,
  chooseTask,
  commitsIn,
  completion,
  continueLedger,
  createLedger,
  currentVerifications,
  HYPOTHESIS_STATES,
  HypothesisState,
  invalidateOp,
  investigationsSinceReady,
  isUnfinished,
  LedgerStatus,
  lookupProblem,
  nextRef,
  nextStep,
  recordChange,
  recordInspection,
  recordOp,
  recordRepeat,
  recordRetry,
  recordVerification,
  renderBrief,
  renderTaskReport,
  setLedgerStatus,
  setUnknowns,
  stepProblem,
  syncPlan,
  TASK_BRIEF_HEADER,
  TaskLedger,
  TaskSummary,
  testConvention,
  verificationOf,
} from "core/util/taskLedger";
import type { InspectedChange } from "core/edit/journal/inspect";
import { inferRole } from "core/util/contextMap";
import { v4 as uuidv4 } from "uuid";

import { IIdeMessenger } from "../context/IdeMessenger";
import { ALREADY_KNOWN, CondenseHelp } from "../redux/util/condense";
import { lastUserIndex, userMessageText } from "./agentPlan";
import { onRuntimeChange, peekRuntime, userTaskId } from "./agentRuntime";
import { fileFingerprint } from "./staleFileGuard";
import { taskRefOfToolCall } from "./taskRef";

/**
 * Task execution service: the one place where a session's task, the evidence it gathered and what
 * it keeps repeating come together. Every tool call passes through `beforeTool` and `afterTool`;
 * the request builder asks for `taskNote`; the live runtime state feeds edits, plan and status.
 *
 *   task ledger        core/util/taskLedger.ts     durable, per task, saved through core
 *   evidence registry  core/util/evidence.ts       results of this session and their versions
 *   loop control       core/util/loopControl.ts    repetition, from executed operations
 *
 * Nothing here calls a model. Bookkeeping never breaks a tool call: without versions (or a core
 * that does not answer) tools simply run.
 */

interface Session {
  id: string;
  ledger?: TaskLedger;
  registry: EvidenceRegistry;
  trace: OpTrace[];
  /** Set while the agent goes round in circles; cleared by the next thing it achieves. */
  loop?: LoopFinding;
  /** User message the task was last chosen for, and when it was first seen. */
  messageId?: string;
  messageAt: number;
  wantsFresh: boolean;
  /** The task was just taken over: what it had read is loaded once for the request. */
  resume?: boolean;
  /** Repeats of a failed call let through because the workspace had changed, per call. */
  retried: Map<string, number>;
  /** The original request is not part of this conversation: the brief has to carry it. */
  takenOver: boolean;
  /** Several unfinished tasks fit; the user has to say which one. */
  choice?: TaskSummary[];
  /** The plan as it was last copied to the ledger. */
  planSeen?: string;
  /** Picked by the user before sending a message. */
  picked?: string;
  /** What the edits since the last request left in the files, for the next one. */
  editNote?: string;
  inFlight: Map<string, Promise<void>>;
  /** What the request is about, for choosing the lines that matter. */
  targets?: TaskTargets;
  /** Tool calls whose results the last request really contained, in full. */
  visible: Set<string>;
  /** Results that came in since: they will be in the next one. */
  since: Set<string>;
  /** Which calls carry the result with an id: the one that ran, and those it was handed back to. */
  holders: Map<string, Set<string>>;
  /** Counter for ids where there is no task. */
  refs: number;
  /** State of the workspace the evidence was last checked against. */
  checked?: EvidenceVersion;
  /** Repository the Git tools are about, unless the model names another. */
  repo?: string;
  heads: Map<string, { head: string; ref: string }>;
  /** Times an unchanged result was collected again on the model's word. */
  refreshed: Map<string, number>;
  /** Times a result was handed back in full, per call. */
  restored: Map<string, number>;
  /** Nothing new for so long that the turn has to end with what is known. */
  stuck: boolean;
  /** The status is decided; late news of the turn does not make the task active again. */
  turnEnded?: boolean;
}

const MAX_SESSIONS = 5;
const MAX_TRACE = 40;
const SAVE_DELAY_MS = 500;

const sessions = new Map<string, Session>();
const listeners = new Set<() => void>();
let version = 0;

function sessionFor(id: string): Session {
  let s = sessions.get(id);
  if (s) sessions.delete(id);
  else
    s = {
      id,
      registry: new EvidenceRegistry(),
      trace: [],
      messageAt: 0,
      wantsFresh: false,
      retried: new Map(),
      takenOver: false,
      inFlight: new Map(),
      visible: new Set(),
      since: new Set(),
      holders: new Map(),
      refs: 0,
      heads: new Map(),
      refreshed: new Map(),
      restored: new Map(),
      stuck: false,
    };
  sessions.set(id, s);
  while (sessions.size > MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined) break;
    sessions.delete(oldest);
  }
  return s;
}

function changed(s: Session) {
  version++;
  if (s.ledger) scheduleSave(s.ledger);
  for (const l of listeners) l();
}

export const taskView = {
  subscribe(cb: () => void) {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  },
  getVersion: () => version,
  ledger: (sessionId: string) => sessions.get(sessionId)?.ledger,
  looping: (sessionId: string) => !!sessions.get(sessionId)?.loop,
  picked: (sessionId: string) => sessions.get(sessionId)?.picked,
};

// ---------------------------------------------------------------- persistence

let messenger: IIdeMessenger | undefined;
let unsubscribe: (() => void) | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
const dirty = new Map<string, TaskLedger>();
let saving: Promise<void> = Promise.resolve();

function scheduleSave(ledger: TaskLedger) {
  if (!ledger.workspace) return; // no workspace, or a core that does not store tasks
  dirty.set(ledger.id, ledger);
  timer ??= setTimeout(() => void flushTasks(), SAVE_DELAY_MS);
}

/** Writes what is not saved yet. Writes never overlap, so an older state cannot arrive last. */
export function flushTasks(): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = undefined;
  if (dirty.size === 0 || !messenger) return saving;
  const batch = [...dirty.values()];
  dirty.clear();
  const m = messenger;
  saving = saving.then(async () => {
    for (const ledger of batch) {
      try {
        const res = await m.request("tasks/save", { ledger });
        if (res.status === "success" && !res.content.saved)
          await adoptStored(m, ledger);
      } catch (e) {
        console.warn("Could not save the task", e);
      }
    }
  });
  return saving;
}

/** Another window got further with this task: go on from there instead of overwriting it. */
async function adoptStored(m: IIdeMessenger, ours: TaskLedger) {
  const res = await m.request("tasks/load", {
    workspace: ours.workspace,
    id: ours.id,
  });
  if (res.status !== "success" || !res.content) return;
  for (const s of sessions.values())
    if (s.ledger?.id === ours.id) s.ledger = res.content;
}

export function initTaskExecution(ideMessenger: IIdeMessenger) {
  messenger = ideMessenger;
  unsubscribe?.();
  unsubscribe = onRuntimeChange(syncRuntime);
}

/** For tests: forget everything that is only in memory, like a restarted extension. */
export function resetTaskExecution() {
  if (timer) clearTimeout(timer);
  timer = undefined;
  dirty.clear();
  sessions.clear();
}

// ------------------------------------------------------- the task of a message

const FRESH =
  /\b(again|refresh|re-?(read|check|run|fetch|load|search|scan|inspect)|fresh|up[- ]to[- ]date|latest state)\b/i;

async function listTasks(m: IIdeMessenger) {
  try {
    const res = await m.request("tasks/list", undefined);
    if (res.status === "success") return res.content;
  } catch {
    /* no store: the task lives in this window only */
  }
  return { workspace: "", repos: [] as string[], tasks: [] as TaskSummary[] };
}

async function loadLedger(
  m: IIdeMessenger,
  workspace: string,
  id: string,
): Promise<TaskLedger | undefined> {
  await flushTasks();
  const res = await m.request("tasks/load", { workspace, id });
  return res.status === "success" ? res.content : undefined;
}

/** Another task moves out of this session; it stays in the store as it is. */
function leaveCurrent(s: Session, now: number) {
  if (s.ledger && isUnfinished(s.ledger) && s.ledger.status === "active")
    setLedgerStatus(s.ledger, "waiting", now);
  if (s.ledger) scheduleSave(s.ledger);
  s.trace = [];
  s.loop = undefined;
  s.stuck = false;
  s.planSeen = undefined;
}

/** Another task comes with ids of its own: `E3` must not be two things. */
function forgetEvidence(s: Session) {
  s.registry.clear();
  s.holders.clear();
}

/**
 * Called when a request starts. For a message not seen yet it decides which task it is about: the
 * one of this session, an unfinished one of the workspace, or a new one. Chat mode has no task,
 * but its results are versioned and reused like the others'.
 */
export async function taskRequestStarted(
  m: IIdeMessenger,
  sessionId: string,
  history: ChatHistoryItem[],
  withTask = true,
): Promise<void> {
  const i = lastUserIndex(history);
  if (i < 0) return;
  const id = userTaskId(history[i], i);
  const s = sessionFor(sessionId);
  s.turnEnded = false;
  if (s.messageId === id) return;
  const now = Date.now();
  const text = userMessageText(history[i]);
  s.messageId = id;
  s.messageAt = now;
  s.wantsFresh = FRESH.test(text);
  s.loop = undefined;
  s.stuck = false;
  s.refreshed.clear();
  s.restored.clear();
  s.targets = taskTargets(text);
  // the user has spoken: what failed before may have been put right
  s.trace = s.trace.filter((o) => o.outcome !== "failed");
  s.retried.clear();
  s.choice = undefined;
  messenger ??= m;
  if (!withTask) return;

  try {
    const { workspace, repos, tasks } = await listTasks(m);
    // the session was reopened: its task is the one that names it
    if (
      !s.ledger &&
      history.slice(0, i).some((h) => h.message.role === "user")
    ) {
      for (const t of tasks) {
        const ledger = await loadLedger(m, workspace, t.id);
        if (ledger?.sessions.at(-1) === sessionId) {
          s.ledger = ledger;
          await checkLedger(m, ledger, now);
          break;
        }
      }
    }
    const choice = s.picked
      ? ({ action: "continue", id: s.picked } as const)
      : chooseTask(text, s.ledger, tasks);
    s.picked = undefined;

    if (choice.action === "continue") {
      if (choice.id !== s.ledger?.id) {
        const ledger = await loadLedger(m, workspace, choice.id);
        if (ledger) {
          leaveCurrent(s, now);
          s.ledger = ledger;
          forgetEvidence(s);
          s.takenOver = true;
          s.resume = true;
          await checkLedger(m, ledger, now);
        }
      }
      if (s.ledger) continueLedger(s.ledger, sessionId, text, now);
    } else if (choice.action === "ask") {
      leaveCurrent(s, now);
      s.ledger = undefined;
      s.choice = tasks.filter((t) => choice.ids.includes(t.id));
    }
    if (!s.ledger || choice.action === "new") {
      if (choice.action !== "ask") {
        leaveCurrent(s, now);
        const lastRef = s.ledger?.lastRef ?? s.refs;
        s.ledger = createLedger({
          id: uuidv4(),
          workspace,
          repo: repos.length === 1 ? repos[0] : undefined,
          sessionId,
          request: text,
          now,
        });
        // the ids of the earlier task are in this conversation: they keep their meaning
        s.ledger.lastRef = lastRef;
        s.takenOver = false;
      }
    }
    if (s.ledger) {
      s.targets = taskTargets(
        [s.ledger.request, ...s.ledger.followUps, text].join("\n"),
      );
      s.repo ??= s.ledger.repo;
    }
    changed(s);
  } catch (e) {
    console.warn("Could not determine the task", e);
  }
}

/** The user chose an unfinished task: the next message of this session continues it. */
export function pickTask(sessionId: string, id: string | undefined) {
  const s = sessionFor(sessionId);
  s.picked = id;
  version++;
  for (const l of listeners) l();
}

export async function abandonTask(m: IIdeMessenger, id: string) {
  const { workspace } = await listTasks(m);
  const ledger = await loadLedger(m, workspace, id);
  if (!ledger) return;
  setLedgerStatus(ledger, "abandoned", Date.now());
  await m.request("tasks/save", { ledger });
}

export async function unfinishedTasksOf(
  m: IIdeMessenger,
): Promise<TaskSummary[]> {
  return (await listTasks(m)).tasks;
}

// ----------------------------------------------------------------- tool calls

const BOOKKEEPING = new Set<string>([
  T.UpdatePlan,
  T.AskUser,
  T.SaveTaskState,
  T.GetTaskState,
  T.GetProjectMemory,
  T.UpdateProjectMemory,
]);

const callContext = (
  s: Session,
  callId: string,
  now: number,
): Pick<CallContext, "epoch" | "callId" | "visible" | "now"> => ({
  epoch: s.messageId ?? "",
  callId,
  visible: (id) => s.visible.has(id) || s.since.has(id),
  now,
});

async function versionOf(
  m: IIdeMessenger,
  since?: number,
): Promise<EvidenceVersion | undefined> {
  try {
    const res = await m.request(
      "evidence/version",
      since === undefined ? undefined : { since },
    );
    return res.status === "success" ? res.content : undefined;
  } catch {
    return undefined;
  }
}

const NO_VERSION: EvidenceVersion = {
  workspace: 0,
  gitHead: "",
  gitIndex: "",
  watched: true,
};

interface CallVersion {
  /** Missing: the result must not be reused. */
  key?: string;
  watched: boolean;
  /** For the version of the one repository a result turns out to be from. */
  raw?: EvidenceVersion;
}

async function currentVersion(
  m: IIdeMessenger,
  tool: string,
  args: any,
  known?: { raw?: EvidenceVersion; repo?: string },
): Promise<CallVersion> {
  const scope = scopeOf(tool, args);
  if (!scope) return { watched: false };
  if (scope === "file") {
    const fp = await fileFingerprint(m.ide, args?.filepath);
    return { key: fp && versionKey(scope, NO_VERSION, fp), watched: true };
  }
  const raw = known?.raw ?? (await versionOf(m));
  return raw
    ? {
        key: versionKey(scope, raw, undefined, known?.repo),
        watched: raw.watched,
        raw,
      }
    : { watched: false };
}

/** Everything a call can depend on, to tell whether trying it again makes sense. */
async function worldOf(m: IIdeMessenger): Promise<string | undefined> {
  const raw = await versionOf(m);
  return raw && versionKey("git-tree", raw);
}

const shortPath = (uri: string) =>
  normalizePathArg(uri).split("/").slice(-2).join("/");
const listFiles = (files: string[]) =>
  files.slice(0, 3).map(shortPath).join(", ") + (files.length > 3 ? ", …" : "");
/** With more changed files than this a search is made again instead of being checked against them. */
const MAX_CHECKED_FILES = 20;

/**
 * Compares what is known with the workspace as it is now: what a change does not touch goes on
 * counting, the rest is dropped and marked in the task with the reason. Cheap when nothing changed:
 * one message to the core, which looks at a handful of file stats.
 */
async function refresh(
  m: IIdeMessenger,
  s: Session,
): Promise<EvidenceVersion | undefined> {
  const before = s.checked;
  const raw = await versionOf(m, before?.workspace);
  if (!raw) return undefined;
  s.checked = raw;
  const moved = !before || before.workspace !== raw.workspace;
  if (
    !moved &&
    before.gitHead === raw.gitHead &&
    before.gitIndex === raw.gitIndex
  )
    return raw;

  const files = raw.changed?.files;
  const texts = new Map<string, string | undefined>();
  const changedFiles = async () => {
    for (const f of files ?? [])
      if (!texts.has(f))
        texts.set(f, await m.ide.readFile(f).catch(() => undefined));
    return (files ?? []).map((path) => ({ path, text: texts.get(path) }));
  };
  const now = Date.now();
  const prints = new Map<string, string | undefined>();
  const drop = (e: EvidenceEntry, why: string) => {
    s.registry.forget(e);
    if (s.ledger) invalidateOp(s.ledger, e.key, why, now);
  };
  for (const e of s.registry.list()) {
    const scope = e.version ? scopeOf(e.tool, e.args) : undefined;
    if (!scope) continue;
    if (scope === "file") {
      const path = normalizePathArg(String(e.args.filepath ?? ""));
      if (
        !moved ||
        (files && !files.some((f) => normalizePathArg(f).endsWith(path)))
      )
        continue;
      if (!prints.has(path))
        prints.set(path, (await currentVersion(m, e.tool, e.args)).key);
      if (prints.get(path) !== e.version) drop(e, "the file changed");
      continue;
    }
    const key = versionKey(scope, raw, undefined, e.repo);
    if (key === e.version) continue;
    if (scope !== "workspace") {
      drop(
        e,
        scope === "git-tree" && files?.length
          ? `${listFiles(files)} changed`
          : scope === "git-tree"
            ? "the work tree changed"
            : "commits or branches changed",
      );
      continue;
    }
    // only what is known to be one step behind can be judged by the files of that step
    const sameStep = workspaceCounter(e.version) === before?.workspace;
    if (
      sameStep &&
      raw.changed &&
      raw.changed.files.length <= MAX_CHECKED_FILES &&
      stillHolds(e, {
        files: e.tool === T.GrepSearch ? await changedFiles() : [],
        structure: raw.changed.structure,
      })
    )
      s.registry.rebase(e, key, raw.changed.files.map(shortPath));
    else
      drop(e, files?.length ? `${listFiles(files)} changed` : "files changed");
  }
  changed(s);
  return raw;
}

/** Before a request: what it says about the task must not rest on results that are out of date. */
export async function refreshEvidence(
  m: IIdeMessenger,
  sessionId: string,
): Promise<void> {
  const s = sessions.get(sessionId);
  if (s && s.registry.list().length > 0) await refresh(m, s);
}

/** A task that comes from disk: which of its results still hold. */
async function checkLedger(m: IIdeMessenger, t: TaskLedger, now: number) {
  const raw = await versionOf(m);
  const prints = new Map<string, string | undefined>();
  for (const o of [...t.ops]) {
    if (o.status !== "ok" || o.stale || !o.version) continue;
    if (o.version.startsWith("f:")) {
      if (!prints.has(o.target))
        prints.set(
          o.target,
          (await currentVersion(m, T.ReadFile, { filepath: o.target })).key,
        );
      if (stored(prints.get(o.target)) !== o.version)
        invalidateOp(t, o.key, "the file changed", now);
    } else if (o.version.startsWith("c:") && raw) {
      if (stored(versionKey("git-head", raw, undefined, o.repo)) !== o.version)
        invalidateOp(t, o.key, "another commit is checked out", now);
    } else if (o.version !== "o") o.unchecked = true;
  }
}
const stored = (version: string | undefined) => version?.slice(0, 160);

export type ToolDecision =
  /** Run it, with other arguments if only part of the answer is missing. */
  | { action: "run"; args?: Record<string, unknown>; note?: string }
  /** The answer is known: hand it back without running anything. */
  | { action: "answer"; output: ContextItem[] }
  /** Not run, and that is an error the model has to deal with. */
  | { action: "refuse"; message: string };

/** What `afterTool` needs to know about how the call was let through. */
export interface ToolTicket {
  decision: ToolDecision;
  version?: CallVersion;
  startedAt: number;
  done: () => void;
}

const withNote = (items: ContextItem[], note: string): ContextItem[] =>
  items.map((item, i) =>
    i === 0 ? { ...item, content: `${note}\n${item.content}` } : item,
  );

const MAX_RETRIES = 2;

/**
 * An update_plan call in which steps are marked done that nothing executed supports: those stay in
 * progress, and the model is told why. The plan then says what happened, not what was claimed.
 */
function provenPlan(s: Session, args: any): ToolDecision {
  const t = s.ledger;
  const plan = peekRuntime(s.id)?.plan ?? [];
  if (!t) return { action: "run" };
  const open: string[] = [];
  const check = (item: any, text: string | undefined) => {
    if (normalizeStatus(item?.status) !== "done" || !text) return item;
    if (plan.some((p) => p.text === text && p.status === "done")) return item;
    const problem = stepProblem(t, text);
    if (!problem) return item;
    open.push(`"${text.slice(0, 80)}": ${problem}`);
    return { ...item, status: "in_progress" };
  };
  const next = { ...args };
  if (Array.isArray(args?.steps))
    next.steps = args.steps.map((x: any) =>
      check(x, x?.text && String(x.text)),
    );
  if (Array.isArray(args?.set))
    next.set = args.set.map((x: any) =>
      check(
        x,
        plan[Number(x?.step) - 1]?.text ??
          (next.steps?.[Number(x?.step) - 1]?.text as string | undefined),
      ),
    );
  return open.length === 0
    ? { action: "run" }
    : {
        action: "run",
        args: next,
        note: `[Not marked done, because nothing shows it yet: ${open.join("; ")}. Do it, then update the plan.]`,
      };
}

/** The hypotheses of a save_task_state call, checked against what was already ruled out. */
function saveFindings(s: Session, args: any, now: number): string | undefined {
  const t = s.ledger;
  if (!t) return undefined;
  const refusals: string[] = [];
  for (const h of Array.isArray(args?.hypotheses) ? args.hypotheses : []) {
    const state = String(h?.state) as HypothesisState;
    const refusal = addFinding(
      t,
      {
        kind: "hypothesis",
        text: String(h?.text ?? ""),
        state: HYPOTHESIS_STATES.includes(state) ? state : "unconfirmed",
        evidence: h?.evidence ? String(h.evidence) : undefined,
      },
      now,
    );
    if (refusal) refusals.push(refusal);
  }
  const before = JSON.stringify(t.findings);
  const texts = (v: unknown) =>
    (Array.isArray(v) ? v : v ? [v] : []).map((x) => String(x));
  for (const text of texts(args?.findings))
    addFinding(t, { kind: "fact", text }, now);
  for (const text of texts(args?.decisions))
    addFinding(t, { kind: "decision", text }, now);
  if (args?.unknowns !== undefined) setUnknowns(t, texts(args.unknowns), now);
  // the same conclusion written down again is not a step forward
  const said = args?.findings ?? args?.hypotheses ?? args?.decisions;
  if (said && JSON.stringify(t.findings) === before)
    push(
      s,
      {
        key: "save_task_state:same",
        outcome: "ran",
        progress: false,
        summary: "wrote down the same conclusion again",
      },
      now,
    );
  changed(s);
  return refusals.length ? refusals.join("\n") : undefined;
}

/** The user's reason or the workspace's: why a known call is made again. */
function noteRetry(s: Session, tool: string, args: any, why: string) {
  if (s.ledger)
    recordRetry(
      s.ledger,
      `${tool} ${targetOf(tool, args)}`.trim(),
      why,
      Date.now(),
    );
}

const relevant = (s: Session, items: ContextItem[], max: number) =>
  relevantLines(s, renderContextItems(items), max);
function relevantLines(s: Session, text: string, max: number): string {
  if (!s.targets) return text.slice(0, max);
  // what the extension itself says around a result does not count
  const own = /^(repo: |\(repository data: |\[E\d+: )/;
  return excerpt(
    text
      .split("\n")
      .filter((l) => !own.test(l))
      .join("\n"),
    s.targets,
    max,
  );
}
const EXCERPT_CHARS = 700;

/** `get_task_state evidence="E4"`: the kept result, or the call once more for a stated reason. */
async function evidenceById(
  m: IIdeMessenger,
  s: Session,
  call: ToolCallState,
  now: number,
): Promise<ToolDecision> {
  const args = call.parsedArgs ?? {};
  const ref = String(args.evidence).trim().toUpperCase();
  await refresh(m, s);
  const entry = s.registry.byRef(ref);
  if (!entry) {
    const op = s.ledger?.ops.find((o) => o.ref === ref);
    return {
      action: "refuse",
      message: op
        ? `${ref} (${op.tool} ${op.target}) ${op.stale ? `is out of date: ${op.stale}` : "is not kept any more"}. Call ${op.tool} for it if you need it.`
        : `There is no result ${ref}. The ids are in the task state at the end of the conversation.`,
    };
  }
  const why = String(args.refresh ?? "").trim();
  if (why && scopeOf(entry.tool, entry.args)) {
    const times = s.refreshed.get(entry.key) ?? 0;
    if (times < MAX_RETRIES) {
      s.refreshed.set(entry.key, times + 1);
      const res = await m.request("tools/call", {
        toolCall: {
          id: call.toolCallId,
          type: "function",
          function: {
            name: entry.tool,
            arguments: JSON.stringify(entry.args),
          },
        },
      });
      if (res.status !== "success" || res.content.errorMessage)
        return {
          action: "refuse",
          message:
            res.status === "success"
              ? res.content.errorMessage!
              : "The call could not be made again.",
        };
      noteRetry(s, entry.tool, entry.args, why);
      const version = await currentVersion(m, entry.tool, entry.args, {
        raw: s.checked,
        repo: entry.repo,
      });
      const { novel, summary } = keep(
        s,
        call.toolCallId,
        entry.tool,
        entry.args,
        version,
        res.content.contextItems,
        { now, ms: Date.now() - now, repo: entry.repo },
      );
      push(
        s,
        {
          key: `refresh:${entry.key}`,
          outcome: "ran",
          progress: novel,
          summary,
        },
        now,
      );
      changed(s);
      return {
        action: "answer",
        output: withNote(
          res.content.contextItems,
          `[${s.registry.get(entry.tool, entry.args)?.ref ?? ref}: collected again (${why.slice(0, 120)}). ${novel ? "It is different from before." : "It is the same as before."}]`,
        ),
      };
    }
  }
  const given = s.registry.give(entry, callContext(s, call.toolCallId, now));
  return known(s, call, entry.tool, entry.key, given, now) ?? { action: "run" };
}

/** The answer for a call whose result is known, or undefined if it has to run. */
function known(
  s: Session,
  call: ToolCallState,
  tool: string,
  key: string,
  d: ReturnType<EvidenceRegistry["decide"]>,
  now: number,
): ToolDecision | undefined {
  if (d.action !== "reuse" && d.action !== "visible") return undefined;
  const since = d.survived?.length
    ? `Changed since, without touching it: ${d.survived.join(", ")}.`
    : "Nothing it depends on has changed since.";
  if (d.action === "reuse") {
    if (!d.partOf) hold(s, d.ref, call.toolCallId);
    repeated(s, key, d.partOf ? "referred" : "reused", d.summary, now);
    return {
      action: "answer",
      output: withNote(
        d.items,
        `[${d.ref}: collected earlier, so nothing was run. ${d.summary}. ${since}]`,
      ),
    };
  }
  repeated(s, key, d.times > 1 ? "blocked" : "referred", d.summary, now);
  const lines = d.times > 1 ? "" : relevant(s, d.items, EXCERPT_CHARS);
  return {
    action: "answer",
    output: [
      {
        name: ALREADY_KNOWN,
        description: `${tool}: not run again`,
        content:
          d.times > 1
            ? blockedText(s, tool, `${d.ref}, ${d.summary}`, d.times)
            : `${d.ref}: this was collected already and is above in this conversation, so nothing was run. ${d.summary}. ${since}${lines ? `\nLines of it that matter for the task:\n${lines}` : ""}`,
      },
    ],
  };
}

function hold(s: Session, ref: string, callId: string) {
  s.since.add(callId);
  s.holders.set(ref, (s.holders.get(ref) ?? new Set()).add(callId));
}

/** Puts a result into the registry under a new id. */
function keep(
  s: Session,
  callId: string,
  tool: string,
  args: any,
  version: CallVersion | undefined,
  items: ContextItem[],
  about: { now: number; ms: number; repo?: string; head?: string },
) {
  const scope = scopeOf(tool, args);
  const key =
    version?.raw && scope && scope !== "file" && about.repo
      ? versionKey(scope, version.raw, undefined, about.repo)
      : version?.key;
  const ref = s.ledger ? nextRef(s.ledger) : `E${++s.refs}`;
  hold(s, ref, callId);
  const { novel, summary } = s.registry.record(tool, args, key, items, {
    epoch: s.messageId ?? "",
    now: about.now,
    callId,
    ref,
    repo: about.repo,
  });
  return { novel, summary, ref, key };
}

/** With several repositories, a Git call that does not say which one it means gets it said. */
function withRepo(s: Session, tool: string, args: any, repo?: string): any {
  return /^git_/.test(tool) &&
    repo &&
    !args.repo &&
    !args.path &&
    (s.checked?.repos?.length ?? 0) > 1
    ? { ...args, repo }
    : args;
}

export async function beforeTool(
  m: IIdeMessenger,
  sessionId: string,
  history: ChatHistoryItem[],
  call: ToolCallState,
): Promise<ToolTicket> {
  const s = sessionFor(sessionId);
  const tool = call.toolCall.function.name;
  const startedAt = Date.now();
  let args = call.parsedArgs ?? {};
  const ticket = (
    decision: ToolDecision,
    v?: CallVersion,
    done = () => {},
  ): ToolTicket => ({ decision, version: v, startedAt: Date.now(), done });

  if (tool === T.SaveTaskState) {
    const message = saveFindings(s, args, startedAt);
    return ticket(message ? { action: "refuse", message } : { action: "run" });
  }
  if (tool === T.GetTaskState) {
    if (args.evidence) return ticket(await evidenceById(m, s, call, startedAt));
    await flushTasks();
  }
  if (tool === T.UpdatePlan) return ticket(provenPlan(s, args));
  if (BOOKKEEPING.has(tool)) return ticket({ action: "run" });

  // the state before something with side effects is on disk before it happens
  if (call.tool && !call.tool.readonly) await flushTasks();

  const scoped = !!scopeOf(tool, args);
  const raw = scoped ? await refresh(m, s) : undefined;
  const asked = args;
  // it goes on with the one of this task, not with that of the file that is open
  args = withRepo(s, tool, args, s.repo);
  const key = operationKey(tool, args);
  const now = Date.now();
  const run: ToolDecision =
    args === asked ? { action: "run" } : { action: "run", args };

  let failures = failuresOf(s.trace, key);
  const last = s.trace.filter((o) => o.key === key).at(-1);
  if (failures >= FAILURE_LIMIT && last?.world) {
    const times = s.retried.get(key) ?? 0;
    // something changed since it failed; not for ever, the call may change things itself
    if (times < MAX_RETRIES && (await worldOf(m)) !== last.world) {
      s.retried.set(key, times + 1);
      s.trace = s.trace.filter((o) => o.key !== key);
      s.loop = undefined;
      failures = 0;
      noteRetry(s, tool, args, "it failed before; the workspace changed since");
    }
  }
  if (failures >= FAILURE_LIMIT) {
    if (s.ledger) recordRepeat(s.ledger, key, "prevented", now);
    changed(s);
    return ticket({
      action: "refuse",
      message: `Not run: this exact call failed ${failures} times in the same way (${last?.error ?? "no details"}). Change the arguments or take another way.`,
    });
  }
  if (!scoped) return ticket(run);

  // the same question asked twice in one step: the second waits for the first
  for (let first = s.inFlight.get(key); first; first = s.inFlight.get(key))
    await first;
  let release = () => {};
  s.inFlight.set(key, new Promise<void>((resolve) => (release = resolve)));
  const done = () => {
    s.inFlight.delete(key);
    release();
  };

  const v = await currentVersion(m, tool, args, {
    raw,
    repo: s.registry.get(tool, args)?.repo,
  });
  if (v.key === undefined) return ticket(run, v, done);

  const context: CallContext = {
    ...callContext(s, call.toolCallId, now),
    freshSince: s.wantsFresh ? s.messageAt : undefined,
    watched: v.watched,
  };
  const d = s.registry.decide(tool, args, v.key, context);
  const answer = known(s, call, tool, key, d, now);
  if (answer) {
    const lines = /^read_file/.test(tool)
      ? /lines (\d+)-(\d+)/.exec("summary" in d ? d.summary : "")
      : null;
    if (lines && s.ledger)
      s.ledger.metrics.linesNotReread +=
        Number(lines[2]) - Number(lines[1]) + 1;
    return ticket(answer, v, done);
  }
  if (d.action === "narrow") {
    const [a, b] = d.known;
    if (s.ledger) s.ledger.metrics.linesNotReread += b - a + 1;
    return ticket(
      {
        action: "run",
        args: { ...args, startLine: d.startLine, endLine: d.endLine },
        note: `[Lines ${a}-${b} of this file are above already (${d.ref}) and unchanged; only lines ${d.startLine}-${d.endLine} were read.]`,
      },
      v,
      done,
    );
  }

  // it has to run: is that still looking for something, or only looking on?
  const same =
    tool === T.GrepSearch && !s.wantsFresh
      ? s.registry.sameTerms(args, v.key)
      : [];
  if (same.length >= 2) {
    const entry = same.at(-1)!;
    const given = known(
      s,
      call,
      tool,
      key,
      s.registry.give(entry, context),
      now,
    );
    if (given) return ticket(given, v, done);
  }
  const problem = s.ledger && !s.wantsFresh && lookupProblem(s.ledger);
  if (problem) {
    repeated(s, key, "blocked", `${tool} ${targetOf(tool, args)}`, now);
    return ticket({ action: "refuse", message: problem }, v, done);
  }

  const before = s.ledger?.ops.find((o) => o.key === key);
  const was = d.action === "run" ? d.was : undefined;
  const why =
    was?.because === "asked"
      ? "the user asked for a fresh look"
      : (before?.stale ??
        (was ? "what it depends on changed" : undefined) ??
        (before?.status === "failed" ? "it failed before" : undefined) ??
        (before ? "the earlier result is not kept any more" : undefined));
  if (why) noteRetry(s, tool, args, why);
  return ticket(run, v, done);
}

function blockedText(
  s: Session,
  tool: string,
  summary: string,
  times: number,
): string {
  const others = s.registry
    .list()
    .slice(-6)
    .map((e) => `- ${e.ref} ${e.tool}: ${e.summary}`);
  return [
    `Not run: ${tool} was asked for this ${times + 1} times and nothing changed since. The result is above in this conversation: ${summary}.`,
    ...(others.length > 1 ? ["What you already have:", ...others] : []),
    s.ledger
      ? `Take a different step now: ${nextStep(s.ledger)}`
      : "Use what you have, or ask for something different.",
  ].join("\n");
}

function push(s: Session, op: OpTrace, now: number) {
  s.trace.push(op);
  s.trace.splice(0, s.trace.length - MAX_TRACE);
  if (op.progress) {
    s.loop = undefined;
    s.stuck = false;
    return;
  }
  const loop = detectLoop(s.trace);
  if (loop && !s.loop && s.ledger) {
    s.ledger.metrics.loops++;
    addEvent(
      s.ledger,
      "loop",
      `${loop.kind}: ${loop.ops.map((o) => o.summary).join("; ")}`,
      now,
    );
  }
  s.loop = loop ?? s.loop;
  if (idleTail(s.trace).length >= GIVE_UP_LIMIT) s.stuck = true;
}

/** Handing the same result back this often is not a matter of room any more. */
const MAX_RESTORED = 2;

function repeated(
  s: Session,
  key: string,
  /** handed back in full, pointed at, or refused */
  how: "reused" | "referred" | "blocked",
  summary: string,
  now: number,
) {
  if (s.ledger) {
    recordRepeat(
      s.ledger,
      key,
      how === "blocked" ? "prevented" : "reused",
      now,
    );
    if (how === "reused") s.ledger.metrics.restored++;
  }
  if (how === "reused") {
    // the model could not see it any more: asking for it is no sign of going in circles
    const times = (s.restored.get(key) ?? 0) + 1;
    s.restored.set(key, times);
    if (times <= MAX_RESTORED) return changed(s);
  }
  push(
    s,
    {
      key,
      outcome: how === "blocked" ? "blocked" : "reused",
      progress: false,
      summary,
    },
    now,
  );
  changed(s);
}

/** Where a call looked: a file, a pattern, a command. */
function targetOf(tool: string, args: any): string {
  const t =
    args?.filepath ??
    args?.path ??
    args?.dirPath ??
    args?.query ??
    args?.pattern ??
    args?.command ??
    args?.url ??
    args?.rev ??
    "";
  const target = String(t);
  return scopeOf(tool, args) === "file" ? normalizePathArg(target) : target;
}

/**
 * Called with what the call returned (or its error), also for calls that were answered from what
 * is known. Returns the output to show, with a note when it brought nothing new.
 */
export function afterTool(
  sessionId: string,
  history: ChatHistoryItem[],
  call: ToolCallState,
  ticket: ToolTicket,
  output: ContextItem[] | undefined,
  error: string | undefined,
): ContextItem[] | undefined {
  ticket.done();
  const s = sessionFor(sessionId);
  const tool = call.toolCall.function.name;
  const args = call.parsedArgs ?? {};
  const now = Date.now();
  if (tool === T.GetTaskState && !error && args.task) {
    void adoptTask(s, String(args.task), now);
    return output;
  }
  if (tool === T.UpdatePlan && !error && s.ledger && args.done_when) {
    addCriteria(
      s.ledger,
      ([] as string[]).concat(args.done_when).map(String),
      now,
    );
    changed(s);
  }
  if (tool === T.UpdatePlan && !error && ticket.decision.action === "run") {
    const { note } = ticket.decision;
    // after the list, which is what the panel reads
    return note
      ? output?.map((x, i) =>
          i === 0 ? { ...x, content: `${x.content}\n${note}` } : x,
        )
      : output;
  }
  if (BOOKKEEPING.has(tool) || ticket.decision.action !== "run") return output;

  const git =
    /^git_/.test(tool) && error === undefined
      ? gitIdentity(renderContextItems(output ?? []))
      : undefined;
  const effective = withRepo(s, tool, ticket.decision.args ?? args, git?.repo);
  // a range that was only read in part is known by what was read
  const key = operationKey(tool, ticket.decision.note ? args : effective);
  const ms = now - ticket.startedAt;
  const t = s.ledger;
  if (error !== undefined) {
    // never kept as a result: the same call may be made again
    const op: OpTrace = {
      key,
      outcome: "failed",
      progress: false,
      error: error.slice(0, 200),
      summary: `${tool} ${targetOf(tool, args)} failed: ${error.slice(0, 120)}`,
    };
    push(s, op, now);
    if (messenger) void worldOf(messenger).then((world) => (op.world = world));
    if (t) {
      recordOp(
        t,
        {
          key,
          tool,
          target: targetOf(tool, args),
          status: "failed",
          summary: error.split("\n")[0],
          novel: false,
          ms,
        },
        now,
      );
      addFailure(t, `${tool} ${targetOf(tool, args)}: ${error.split("\n")[0]}`);
    }
    changed(s);
    return output;
  }

  let items = output ?? [];
  const isEdit = call.tool ? !call.tool.readonly && isEditing(tool) : false;
  if (isEdit) {
    // what it did is recorded from the runtime state, once it is accepted
    if (t) {
      t.metrics.toolCalls++;
      t.metrics.unique++;
      t.metrics.toolMs += ms;
    }
    return output;
  }

  const content = renderContextItems(items);
  const complete = items;
  if (tool === T.ReadSymbol && ticket.version?.key) {
    const short = s.registry.withoutShown(
      args,
      ticket.version.key,
      items,
      callContext(s, call.toolCallId, now),
    );
    items = short.items;
    if (t) t.metrics.linesNotReread += short.left;
  }
  // a Git tool whose repository cannot be told is not taken for an answer later
  const version =
    /^git_/.test(tool) && !git && (s.checked?.repos?.length ?? 0) > 1
      ? undefined
      : ticket.version;
  const {
    novel,
    summary,
    ref,
    key: kept,
  } = keep(s, call.toolCallId, tool, effective, version, complete, {
    now,
    ms,
    repo: git?.repo,
    head: git?.head,
  });
  const mixed = git && gitConsistency(s, git, ref, !!args.repo, now);
  if (mixed) items = withNote(items, mixed);
  if (ticket.decision.note) items = withNote(items, ticket.decision.note);

  const verification = verificationIn(tool, args, content);
  push(
    s,
    { key, outcome: "ran", progress: novel || !!verification, summary },
    now,
  );
  if (!novel && !verification && scopeOf(tool, args)) {
    items = [
      ...items,
      {
        name: "Nothing new",
        description: "",
        hidden: true,
        content: `[Nothing in this result is new: earlier calls already returned it. Another wording of the same question will not help.]`,
      },
    ];
  }
  if (t) {
    recordOp(
      t,
      {
        key,
        tool,
        target: targetOf(tool, args),
        status: "ok",
        summary: summary || summarizeResult(tool, args, items),
        ref,
        version: stored(kept),
        repo: git?.repo,
        head: git?.head,
        ms,
        novel: novel || !!verification,
        effect: !!call.tool && !call.tool.readonly,
      },
      now,
    );
    // what a tool of the user wrote; said by the extension, the script cannot make it up
    const written = items.find((i) => i.name === FILES_WRITTEN);
    if (written && call.tool?.group === CUSTOM_TOOL_GROUP)
      recordChange(
        t,
        {
          op: call.toolCallId,
          tool,
          files: written.description.split("\n"),
          state: "applied",
        },
        now,
      );
    if (verification)
      recordVerification(t, { op: call.toolCallId, ...verification }, now);
    const commits = commitsIn(tool, content);
    if (commits.length > 0) addCommits(t, commits, now);
    const target = targetOf(tool, args);
    if (/^read_(file|symbol)/.test(tool) && inferRole(target) === "test") {
      // one test shows how tests are written here; more of the same would only fill the brief
      const text = testConvention(target, content);
      if (text && !t.findings.some((f) => f.kind === "convention"))
        addFinding(t, { kind: "convention", text }, now);
    }
  }
  changed(s);
  if (call.tool && !call.tool.readonly) void flushTasks();
  return items;
}

/** Repository and commit a Git result says it is from (see `header` in core/git/gitOps.ts). */
function gitIdentity(
  content: string,
): { repo: string; name: string; head?: string } | undefined {
  const line = /^repo: (\S+) at (.+)$/m.exec(content);
  if (!line) return undefined;
  const [repo, ...rest] = line[2].split(" · ");
  const head = rest
    .map((r) => /^HEAD ([0-9a-f]{7,})/.exec(r)?.[1])
    .find(Boolean);
  return { repo: repo.trim(), name: line[1], head };
}

/**
 * Two Git results may only be put together if they are about the same repository in the same state.
 * Where they are not, the result says so before the model gets to use it.
 */
function gitConsistency(
  s: Session,
  git: NonNullable<ReturnType<typeof gitIdentity>>,
  ref: string,
  named: boolean,
  now: number,
): string | undefined {
  const { repo, name, head } = git;
  const seen = s.heads.get(repo);
  const other = [...s.heads].at(-1);
  let note: string | undefined;
  if (seen && head && seen.head !== head)
    note = `HEAD of ${name} is now ${head}; it was ${seen.head} when ${seen.ref} was collected. What ${seen.ref} says about HEAD is about the older commit.`;
  else if (!seen && other)
    note = `This is the repository ${name} (${repo}). ${other[1].ref} was about another one, ${other[0]} at ${other[1].head}: their commits and files must not be mixed.`;
  if (head) {
    s.heads.delete(repo); // keep the latest one last
    s.heads.set(repo, { head, ref });
  }
  if (named || !s.repo) s.repo = repo;
  const t = s.ledger;
  if (t) t.repo = s.repo;
  if (note && t) addEvent(t, "git", note, now);
  return note && `[${note}]`;
}

const EDITING = new Set<string>([
  T.EditExistingFile,
  T.SingleFindAndReplace,
  T.MultiEdit,
  T.ReplaceLines,
  T.InsertLines,
  T.CreateNewFile,
  T.ApplyPatch,
  T.RenameSymbol,
]);
const isEditing = (tool: string) => EDITING.has(tool);

function verificationIn(tool: string, args: any, content: string) {
  if (tool === T.RunTerminalCommand)
    return verificationOf(String(args?.command ?? ""), content);
  if ((tool !== T.RunTests && tool !== T.RunChecks) || args?.logId)
    return undefined;
  const m = /^(.+?) → (PASSED|FAILED|TIMED OUT)(.*)$/m.exec(content);
  if (!m) return undefined;
  const second = content.split("\n")[1] ?? "";
  return {
    kind: tool === T.RunTests ? ("tests" as const) : ("checks" as const),
    label: m[1],
    passed: m[2] === "PASSED",
    summary: /^\[|^Problems|^Last output/.test(second)
      ? `${m[2]}${m[3]}`
      : second,
  };
}

/** The model read an unfinished task the user meant: from now on this conversation is about it. */
async function adoptTask(s: Session, id: string, now: number) {
  if (!messenger || s.ledger?.id === id) return;
  // only when nothing was changed for the present task yet
  if (s.ledger?.changes.length) return;
  const { workspace } = await listTasks(messenger);
  const ledger = await loadLedger(messenger, workspace, id);
  if (!ledger || !isUnfinished(ledger)) return;
  await checkLedger(messenger, ledger, now);
  if (s.ledger) {
    setLedgerStatus(s.ledger, "abandoned", now);
    scheduleSave(s.ledger);
  }
  s.ledger = ledger;
  forgetEvidence(s);
  s.planSeen = undefined;
  s.takenOver = true;
  s.choice = undefined;
  continueLedger(ledger, s.id, "", now);
  changed(s);
}

// ------------------------------------------------------ edits, plan and status

const STATUS: Partial<Record<RuntimeState["status"], LedgerStatus>> = {
  running: "active",
  interrupted: "interrupted",
  failed: "failed",
};

/** What the runtime state knows and the ledger does not yet. */
function syncRuntime(rt: RuntimeState) {
  const s = sessions.get(rt.sessionId);
  const t = s?.ledger;
  if (!s || !t || rt.taskId !== s.messageId) return;
  const now = Date.now();
  let any = false;
  for (const e of rt.edits) {
    const state = e.decision === "accepted" ? "applied" : e.decision;
    if (
      recordChange(t, { op: e.op, tool: e.tool, files: e.files, state }, now)
    ) {
      any = true;
      if (state === "applied")
        push(
          s,
          {
            key: `edit:${e.op}`,
            outcome: "ran",
            progress: true,
            summary: `${e.tool} ${e.files.join(", ")}`,
          },
          now,
        );
    }
  }
  if (
    rt.plan &&
    JSON.stringify(rt.plan.map((p) => [p.text, p.status, p.note])) !==
      s.planSeen
  ) {
    s.planSeen = JSON.stringify(rt.plan.map((p) => [p.text, p.status, p.note]));
    syncPlan(t, rt.plan, now);
    any = true;
  }
  const status = STATUS[rt.status];
  if (
    status &&
    !(status === "active" && s.turnEnded) &&
    setLedgerStatus(t, status, now)
  ) {
    any = true;
    if (status === "interrupted")
      addEvent(t, "interrupted", "the run stopped before it finished", now);
  }
  if (!any) return;
  changed(s);
  if (status !== "active" || rt.edits.some((e) => e.decision === "accepted"))
    void flushTasks();
}

/**
 * The agent stopped calling tools. The task is completed when what it asked for was done and
 * shown, not because the answer sounds final. Returns whether work is left.
 */
export function taskTurnEnded(
  sessionId: string,
  reason: "idle" | "approval",
): boolean {
  const s = sessions.get(sessionId);
  const t = s?.ledger;
  if (!s || !t) return false;
  s.turnEnded = true;
  const { done } = completion(t);
  if (s.stuck && !done && reason === "idle" && !t.blocker) {
    const idle = idleTail(s.trace);
    t.blocker =
      `${idle.length} calls in a row brought nothing new, the last ones: ${[
        ...new Set(idle.slice(-3).map((o) => o.summary)),
      ].join("; ")}`.slice(0, 300);
    addEvent(t, "blocked", t.blocker, Date.now());
  }
  const status: LedgerStatus =
    reason === "approval"
      ? "waiting"
      : done
        ? "completed"
        : t.blocker
          ? "blocked"
          : "waiting";
  if (setLedgerStatus(t, status, Date.now())) changed(s);
  void flushTasks();
  return !done;
}

// ------------------------------------------------------------ for the request

const RESUMED_CODE = "Code this unfinished task had already read";
const RESUME_FILES = 4;
const RESUME_LINES = 160;
const RESUME_CHARS = 9000;

/**
 * What an unfinished task had read when it was cut off, read again from disk now, for the message
 * that takes it up in another conversation. The task itself only keeps paths and line numbers, so
 * without this the first thing a resumed task does is repeat its reads. The results are known to
 * the registry afterwards: asking for the same lines does not run anything.
 */
export async function resumeContext(
  m: IIdeMessenger,
  sessionId: string,
  history: ChatHistoryItem[],
): Promise<ContextItemWithId | undefined> {
  const s = sessions.get(sessionId);
  const t = s?.ledger;
  if (!s || !t || !s.resume) return undefined;
  s.resume = false;
  const ranges = new Map<
    string,
    { from: number; to: number; version?: string }
  >();
  for (const o of [...t.ops].reverse()) {
    const r = /(?:^| in )(\S+) lines (\d+)-(\d+)(?: of (\d+))?/.exec(o.summary);
    if (o.status !== "ok" || !/^read_(file|symbol)/.test(o.tool) || !r)
      continue;
    const from = Number(r[2]);
    const most = from + RESUME_LINES - 1;
    // read to the end: to wherever the end is now
    const to = r[3] === r[4] ? most : Math.min(Number(r[3]), most);
    const known = ranges.get(r[1]);
    if (known) {
      // the latest range counts; an earlier one next to it is taken along
      const a = Math.min(known.from, from);
      const b = Math.max(known.to, to);
      if (b - a < RESUME_LINES) Object.assign(known, { from: a, to: b });
    } else if (ranges.size < RESUME_FILES)
      ranges.set(r[1], { from, to, version: o.version });
  }
  if (ranges.size === 0) return undefined;

  const parts: string[] = [];
  let left = RESUME_CHARS;
  for (const [filepath, { from, to, version }] of ranges) {
    const args = { filepath, startLine: from, endLine: to };
    const call = {
      id: `resume-${uuidv4()}`,
      type: "function" as const,
      function: { name: T.ReadFile, arguments: JSON.stringify(args) },
    };
    try {
      const now = await currentVersion(m, T.ReadFile, args);
      const res = await m.request("tools/call", { toolCall: call });
      const items = res.status === "success" ? res.content.contextItems : [];
      const content = items?.[0]?.content;
      if (!content || res.status !== "success" || res.content.errorMessage) {
        parts.push(`${filepath}: cannot be read any more.`);
        continue;
      }
      if (content.length > left) continue; // the summary still names it
      left -= content.length;
      const { ref } = keep(s, call.id, T.ReadFile, args, now, items, {
        now: Date.now(),
        ms: 0,
      });
      const same = version && stored(now.key) === version;
      const op = t.ops.find(
        (o) => o.status === "ok" && o.summary.includes(`${filepath} lines`),
      );
      if (op)
        Object.assign(op, { ref, stale: undefined, version: stored(now.key) });
      parts.push(
        `${filepath}${same ? "" : " (changed since it was last read)"}:\n${content}`,
      );
    } catch {
      /* the model can still read it */
    }
  }
  if (parts.length === 0) return undefined;
  return {
    id: { providerTitle: "resumed-task", itemId: t.id },
    name: "Resumed task",
    description: "Code this task had already read",
    content: `${RESUMED_CODE}, loaded from disk just now. It is current: go on from here and do not read these lines again.\n${parts.join("\n\n")}`,
  };
}

const MAX_EDIT_NOTE = 3000;

const toInspect = (t: TaskLedger) =>
  t.changes.filter((c) => c.state === "applied" && c.found?.onDisk !== true);

/** Called with every request, so it also drops the diff that the last one showed. */
export function hasEditsToInspect(sessionId: string): boolean {
  const s = sessions.get(sessionId);
  if (s) s.editNote = undefined;
  return !!s?.ledger && toInspect(s.ledger).length > 0;
}

/**
 * Looks at the files after edits were accepted, before the model goes on: the change has to be on
 * disk to count, and the model sees the diff that resulted, not the one it meant to make. A file
 * that was not saved is looked at again with every request until it is.
 */
export async function inspectEdits(
  m: IIdeMessenger,
  sessionId: string,
  history: ChatHistoryItem[],
): Promise<void> {
  const s = sessions.get(sessionId);
  const t = s?.ledger;
  if (!s || !t) return;
  const open = toInspect(t);
  const byTask = new Map<
    string,
    { op: string; files: string[]; settle: boolean }[]
  >();
  for (const c of open) {
    const task = taskRefOfToolCall(sessionId, history, c.op)?.id ?? "";
    byTask.set(task, [
      ...(byTask.get(task) ?? []),
      { op: c.op, files: c.files, settle: !c.found },
    ]);
  }
  const diffs: string[] = [];
  const now = Date.now();
  for (const [journalTask, changes] of byTask) {
    let found: InspectedChange[];
    try {
      const res = await m.request("changes/inspect", { journalTask, changes });
      if (res.status !== "success" || !Array.isArray(res.content)) continue;
      found = res.content;
    } catch {
      continue; // nothing is known then, which is not the same as "not saved"
    }
    for (const { op } of changes) {
      const files = found.filter((f) => f.op === op);
      if (files.length === 0 || files.some((f) => f.state === "unknown"))
        continue;
      const first = !t.changes.find((c) => c.op === op)?.found;
      const sum = (k: "added" | "removed") =>
        files.reduce((n, f) => n + f[k], 0);
      recordInspection(
        t,
        op,
        {
          onDisk: files.every((f) => f.state === "saved"),
          ...(files.some((f) => f.state === "missing") ? { gone: true } : {}),
          added: sum("added"),
          removed: sum("removed"),
        },
        now,
      );
      if (first)
        for (const f of files) if (f.diff) diffs.push(`${f.path}\n${f.diff}`);
    }
  }
  if (diffs.length > 0) {
    const text = diffs.join("\n");
    s.editNote = `Diff of your last edits, read from the files. Check that it is what was asked for and nothing else:\n${text.length > MAX_EDIT_NOTE ? `${text.slice(0, MAX_EDIT_NOTE)}\n… (cut; see git_diff)` : text}`;
  }
  changed(s);
}

/** From how many recorded operations on the state goes with every request. */
const BRIEF_FROM_OPS = 2;
/** Every so many operations without a recorded conclusion, one line asks for it. */
const RECORD_NOTE_FROM_OPS = 6;
const READY_NOTE_AFTER = 2;
const READY_INSIST_AFTER = 5;

// ------------------------------------------- what the model really gets to see

/** Ids of results that the next request will not contain in full. */
function hiddenRefs(
  s: Session,
  history: ChatHistoryItem[],
  replaced: ReadonlyMap<string, string>,
): string[] {
  const from = history.findLastIndex((h) => h.conversationSummary) + 1;
  const there = new Set(
    history
      .slice(from)
      .flatMap((h) => (h.toolCallStates ?? []).map((c) => c.toolCallId))
      .filter((id) => !replaced.has(id)),
  );
  return [...s.holders]
    .filter(([ref, ids]) => {
      if (!s.registry.byRef(ref)) return false;
      for (const id of ids) if (there.has(id) || isResumed(id)) return false;
      return true;
    })
    .map(([ref]) => ref);
}
const isResumed = (callId: string) => callId.startsWith("resume-");

export interface RequestShape {
  at: number;
  messages: Record<string, number>;
  tokens: number;
  share: number;
  /** Results that are in the request in full, shortened, and known but not there. */
  full: string[];
  short: string[];
  missing: string[];
  /** Steps of the model whose reasoning goes along. */
  reasoning: number;
  /** Calls without a result or results without a call; always empty in a sound request. */
  unpaired: string[];
  hasUserRequest: boolean;
  hasTaskState: boolean;
  trimmed: boolean;
}
const MAX_SHAPES = 60;
const shapes = new Map<string, RequestShape[]>();

/** For diagnosis: the structure of the last requests. Ids, roles and sizes, no text. */
export const requestShapes = (sessionId: string) => shapes.get(sessionId) ?? [];

/**
 * Called with the request as it is sent, after everything that shortens or drops messages. From
 * here on "above in this conversation" means what is really in it.
 */
export function requestCompiled(
  sessionId: string,
  messages: ChatMessage[],
  replaced: ReadonlyMap<string, string>,
  about: { trimmed: boolean; tokens: number; share: number },
  history: ChatHistoryItem[],
): void {
  const s = sessions.get(sessionId);
  if (!s) return;
  const calls = new Set<string>();
  const results = new Set<string>();
  const roles: Record<string, number> = {};
  let text = "";
  for (const m of messages) {
    roles[m.role] = (roles[m.role] ?? 0) + 1;
    if (m.role === "tool") results.add(m.toolCallId);
    if (m.role === "assistant")
      for (const c of m.toolCalls ?? []) if (c.id) calls.add(c.id);
    if (m.role === "user") text += `${renderChatMessage(m)}\n`;
  }
  const from = history.findLastIndex((h) => h.conversationSummary) + 1;
  const states = history.slice(from).flatMap((h) => h.toolCallStates ?? []);
  // tools described in the system message: their results are plain text, without ids
  const inText = results.size === 0 && states.length > 0 && !about.trimmed;
  s.visible = new Set(
    (inText ? states.map((c) => c.toolCallId) : [...results]).filter(
      (id) => !replaced.has(id),
    ),
  );
  s.since.clear();
  const resumedThere = text.includes(RESUMED_CODE);
  const full: string[] = [];
  const short: string[] = [];
  const missing: string[] = [];
  for (const [ref, ids] of s.holders) {
    if (!s.registry.byRef(ref)) continue;
    for (const id of ids) if (isResumed(id) && resumedThere) s.visible.add(id);
    const list = [...ids];
    if (list.some((id) => s.visible.has(id))) full.push(ref);
    else if (list.some((id) => results.has(id))) short.push(ref);
    else missing.push(ref);
  }
  const t = s.ledger;
  const last = messages.at(-1);
  const shape: RequestShape = {
    at: Date.now(),
    messages: roles,
    tokens: about.tokens,
    share: Math.round(about.share * 100) / 100,
    full,
    short,
    missing,
    reasoning: roles.thinking ?? 0,
    unpaired: inText
      ? []
      : [
          ...[...calls].filter((id) => !results.has(id)),
          ...[...results].filter((id) => !calls.has(id)),
        ],
    hasUserRequest:
      !t ||
      messages.some((m) =>
        renderChatMessage(m).includes(t.request.slice(0, 60)),
      ),
    hasTaskState: !!last && renderChatMessage(last).includes(TASK_BRIEF_HEADER),
    trimmed: about.trimmed,
  };
  const list = shapes.get(sessionId) ?? [];
  shapes.delete(sessionId);
  shapes.set(sessionId, [...list, shape].slice(-MAX_SHAPES));
  if (shapes.size > MAX_SESSIONS) shapes.delete(shapes.keys().next().value!);
  if (t) {
    t.metrics.requests++;
    t.metrics.lastTokens = about.tokens;
    t.metrics.maxTokens = Math.max(t.metrics.maxTokens, about.tokens);
  }
}

export function taskModelTime(sessionId: string, ms: number) {
  const t = sessions.get(sessionId)?.ledger;
  if (t) t.metrics.modelMs += Math.round(ms);
}

export function taskCompacted(
  sessionId: string,
  kind: "condensed" | "compactions",
  n = 1,
) {
  const t = sessions.get(sessionId)?.ledger;
  if (t) t.metrics[kind] += n;
}

/** What shortening an old result needs to know about it (see redux/util/condense.ts). */
export function condenseHelp(sessionId: string): CondenseHelp {
  const s = sessionFor(sessionId);
  const refOf = (callId: string) =>
    [...s.holders].find(([, ids]) => ids.has(callId))?.[0];
  return {
    byId: !!s.ledger,
    refOf,
    info(callId, tool, args, output) {
      const ref = refOf(callId);
      const op = s.ledger?.ops.find((o) => o.ref === ref);
      return {
        ref: ref && s.registry.byRef(ref) ? ref : undefined,
        summary:
          op?.summary ??
          (ref && s.registry.byRef(ref)?.summary) ??
          summarizeResult(tool, args, [
            { name: "", description: "", content: output },
          ]),
      };
    },
    excerpt: (text, max) => relevantLines(s, text, max),
  };
}

const CARRIED_CHARS = 3000;

/**
 * What a summary of the older conversation has to carry besides the summariser's words: the user's
 * request as it was, and what was found, by id and with the lines that matter.
 */
export function carriedEvidence(sessionId: string): {
  request?: string;
  evidence: string;
} {
  const s = sessions.get(sessionId);
  if (!s) return { evidence: "" };
  const parts: string[] = [];
  let left = CARRIED_CHARS;
  // what was read says more than how it was found
  const all = s.registry.list().reverse();
  const reads = all.filter((e) => /^read_/.test(e.tool));
  for (const e of [...reads, ...all.filter((x) => !reads.includes(x))]) {
    const lines = relevant(s, e.items, 700);
    const text = `${e.ref} ${e.tool}: ${e.summary}${lines ? `\n${lines}` : ""}`;
    if (text.length > left) continue;
    left -= text.length;
    parts.push(text);
  }
  return {
    request: s.ledger?.request,
    evidence: parts.length
      ? `EVIDENCE COLLECTED SO FAR (current; get_task_state evidence="E…" returns one in full):\n${parts.join("\n\n")}`
      : "",
  };
}

/** Nothing new for so long that the turn has to end: what the last request of it says. */
export function giveUpNote(sessionId: string): string | undefined {
  const s = sessions.get(sessionId);
  if (!s?.stuck) return undefined;
  return "\n\nThe last calls brought nothing new, so no tools are available for this answer. Write for the user, from what is known: what was found out (with files and lines), what was changed, and the one specific thing that keeps the task from being finished. Do not announce further steps.";
}

export function taskReport(sessionId: string): string | undefined {
  const s = sessions.get(sessionId);
  if (!s?.ledger) return undefined;
  const list = requestShapes(sessionId).slice(-12);
  return [
    renderTaskReport(s.ledger),
    "",
    "Last requests (results in full / shortened / missing)",
    ...list.map(
      (r, i) =>
        `- ${i - list.length + 1}: ${r.tokens} tokens (${Math.round(r.share * 100)}%), ${r.full.join(" ") || "-"} / ${r.short.join(" ") || "-"} / ${r.missing.join(" ") || "-"}${r.reasoning ? `, reasoning of ${r.reasoning} steps` : ""}${r.trimmed ? ", trimmed" : ""}${r.hasUserRequest ? "" : ", WITHOUT the request"}${r.unpaired.length ? `, unpaired: ${r.unpaired.length}` : ""}`,
    ),
  ].join("\n");
}

// In the developer tools of the webview: __continueTask.report(), __continueTask.requests()
(globalThis as any).__continueTask = {
  report: () => taskReport([...sessions.keys()].at(-1) ?? ""),
  requests: () => requestShapes([...sessions.keys()].at(-1) ?? ""),
};

/** What the model is told about its task at the end of a request, or "". */
export function taskNote(
  sessionId: string,
  history: ChatHistoryItem[] = [],
  replaced: ReadonlyMap<string, string> = new Map(),
): string {
  const s = sessions.get(sessionId);
  if (!s) return "";
  if (s.choice?.length) {
    return [
      "Several unfinished tasks of this workspace fit the user's message. Do not guess: ask with ask_user which one to continue, then call get_task_state with its id as `task`.",
      ...s.choice
        .slice(0, 5)
        .map((c) => `- ${c.id}: ${c.request.slice(0, 120)} (${c.status})`),
    ].join("\n");
  }
  const t = s.ledger;
  if (!t) return "";
  const hidden = hiddenRefs(s, history, replaced);
  // after a single lookup its result, which is right above, says it all
  if (
    !s.takenOver &&
    !s.loop &&
    !s.editNote &&
    t.changes.every((c) => c.found?.onDisk !== false) &&
    hidden.length === 0 &&
    !t.ops.some((o) => o.stale) &&
    t.ops.length < BRIEF_FROM_OPS
  )
    return "";
  // a later message ("continue", "also …") is not what the task is about
  const i = lastUserIndex(history);
  const elsewhere =
    s.takenOver ||
    (i >= 0 &&
      !userMessageText(history[i]).trim().startsWith(t.request.slice(0, 60)));
  const parts = [renderBrief(t, elsewhere, hidden)];
  if (s.editNote) parts.push(s.editNote);
  if (
    t.metrics.unique > 0 &&
    t.metrics.unique % RECORD_NOTE_FROM_OPS === 0 &&
    !t.findings.some((f) => f.kind !== "convention")
  )
    parts.push(
      "If you found the cause or ruled an explanation out, record it with save_task_state (findings, hypotheses): only what is recorded survives this conversation.",
    );
  if (s.loop) {
    parts.push(
      `You are going in circles (${s.loop.length} calls without anything new): ${s.loop.ops
        .slice(-4)
        .map((o) => o.summary)
        .join(
          "; ",
        )}. These will not be run again. Do something else now: ${nextStep(t)} If that is not possible, name the one thing that stops you (update_plan with a blocked step, or ask_user).`,
    );
  } else {
    const n = investigationsSinceReady(t);
    if (n >= READY_INSIST_AFTER)
      parts.push(
        `You have had enough to start for ${n} calls. Make the change with your next call, or name the one specific thing that is missing.`,
      );
    else if (n >= READY_NOTE_AFTER)
      parts.push(
        "You have what this change needs. Start it now; look something up only if the change itself requires it.",
      );
  }
  return parts.join("\n");
}

const CLAIMS_TESTS_PASS =
  /\b(?:all\s+)?(?:the\s+)?(?:new\s+)?tests?\s+(?:now\s+|all\s+|are\s+|is\s+)*(?:pass(?:es|ed|ing)?|green|succeed(?:s|ed)?)\b/i;
const NEGATED =
  /\b(?:not|n't|should|will|would|if|once|whether|until|to make)\b/i;
/** Sentences that begin like an announcement and are none. */
const NO_ANNOUNCEMENT =
  /\?$|\b(?:not|won't|wait|note|mention|point out|recommend|suggest|be happy|be here|know)\b|\bif you\b|\blet me know\b/i;
const ANNOUNCES =
  /^(?:(?:now|next|first|then|ok(?:ay)?|so|alright)[,.]?\s+)*(?:let me|let's|i(?:'ll| will| am going to|'m going to| need to| should)|we (?:should|need to))\b/i;

/**
 * A turn that ended without a tool call although it only announces one, or that reports a test
 * result nobody produced. Returns the note for one more attempt.
 */
export function endOfTurnProblem(
  sessionId: string,
  answer: string,
): string | undefined {
  const t = sessions.get(sessionId)?.ledger;
  const sentences = answer
    .replace(/```[\s\S]*?```/g, " ")
    .split(/(?<=[.!?:])\s+|\n+/)
    .map((x) => x.trim())
    .filter(Boolean);
  const last = sentences.at(-1) ?? "";
  if (ANNOUNCES.test(last) && !NO_ANNOUNCEMENT.test(last)) {
    return `\n\nYou announced "${last.slice(0, 140)}" and stopped without doing it. Call the tool for it now, or give the final answer.${t ? ` ${nextStep(t)}` : ""}`;
  }
  if (t && t.changes.some((c) => c.state === "applied")) {
    const claim = sentences.find(
      (x) => CLAIMS_TESTS_PASS.test(x) && !NEGATED.test(x),
    );
    const passed = currentVerifications(t).some(
      (v) => v.kind === "tests" && v.passed,
    );
    if (claim && !passed) {
      return `\n\nYou wrote "${claim.slice(0, 140)}", but no test run passed since the last change. Run the test now if you may, or correct the answer: say what was changed and that it was not verified.`;
    }
  }
  return undefined;
}

/** Edits of this task were applied in an earlier conversation, which this history does not show. */
export function changedEarlier(
  sessionId: string,
  history: ChatHistoryItem[],
): boolean {
  const here = new Set(
    history.flatMap((h) => (h.toolCallStates ?? []).map((c) => c.toolCallId)),
  );
  return !!sessions
    .get(sessionId)
    ?.ledger?.changes.some((c) => c.state === "applied" && !here.has(c.op));
}

/** Test files this task changed: the agent may run these without being asked to. */
export function changedTestFiles(sessionId: string): string[] {
  const t = sessions.get(sessionId)?.ledger;
  if (!t) return [];
  return [
    ...new Set(
      t.changes
        .filter((c) => c.state === "applied")
        .flatMap((c) => c.files)
        .filter((f) => inferRole(f) === "test"),
    ),
  ];
}

export function ledgerIdOf(sessionId: string): string | undefined {
  const t = sessions.get(sessionId)?.ledger;
  return t?.workspace ? t.id : undefined;
}

/** What is already known for a native call, for a terminal command that asks the same. */
export function knownResult(
  sessionId: string,
  tool: string,
  args: any,
): string | undefined {
  return sessions.get(sessionId)?.registry.get(tool, args)?.summary;
}
