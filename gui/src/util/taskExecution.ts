import { isWorkflowCall } from "core/capabilities/workflowRun";
import { toolHealth } from "core/util/toolHealth";
import {
  ChatHistoryItem,
  ChatMessage,
  ContextItem,
  ContextItemWithId,
  ToolCallDelta,
  ToolCallState,
  Tool,
} from "core";
import { CUSTOM_TOOL_GROUP, FILES_WRITTEN } from "core/tools/custom/types";
import { normalizeStatus } from "core/tools/memory/plan";
import { BuiltInToolNames as T, DATA_TOOL_NAMES } from "core/tools/builtIn";
import {
  renderChatMessage,
  renderContextItems,
} from "core/util/messageContent";
import {
  CallContext,
  comparedWith,
  EvidenceEntry,
  EvidenceRegistry,
  EvidenceVersion,
  KEPT_ON_DISK,
  normalizePathArg,
  operationKey,
  readRange,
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
import {
  codeNames,
  excerpt,
  focus,
  TaskTargets,
  taskTargets,
} from "core/util/relevance";
import { RuntimeState } from "core/util/runtimeState";
import {
  addCommits,
  addCriteria,
  addEvent,
  addFailure,
  addFinding,
  findFindings,
  chooseTask,
  commitsIn,
  completion,
  continueLedger,
  createLedger,
  currentVerifications,
  HYPOTHESIS_STATES,
  HypothesisState,
  invalidateOp,
  readyToImplement,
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
  recordReview,
  recordVerification,
  renderBrief,
  renderTaskReport,
  setLedgerStatus,
  reviewOf,
  setUnknowns,
  speed,
  showFinding,
  showReview,
  stepProblem,
  syncPlan,
  TASK_BRIEF_HEADER,
  TaskLedger,
  TaskSummary,
  isSpec,
  isTestTask,
  testConvention,
  verificationOf,
  stageOf,
} from "core/util/taskLedger";
import type { InspectedChange } from "core/edit/journal/inspect";
import { inferRole } from "core/util/contextMap";
import { ContextBudget, contextBudget } from "core/util/contextBudget";
import {
  advanceParts,
  currentPart,
  itemized,
  nextPart,
  own,
  openParts,
  partView,
  setParts,
  stageOfPart,
} from "core/util/taskParts";
import {
  answered,
  belongsElsewhere,
  canGoOn,
  type ItemUpdate,
  itemsToTake,
  lastRunDue,
  planCreated,
  questionsDue,
  setAside,
  settleItem,
  showItem,
  standingOf,
  testsUnwanted,
  unresolved,
  withoutItems,
} from "core/util/taskPlan";
import { mentions } from "core/util/taskItems";
import { normalizeQuestions } from "core/tools/askUser";
import { editedPathsOf } from "core/util/compactionLedger";
import { toolsAsked } from "core/capabilities/catalog";
import { isAskedFor, toolsThatFit } from "core/util/toolBudget";
import { stripAnsi } from "core/util/ansi";
import { summaryOf } from "core/tools/verification/testResult";
import { userRequestedVerification } from "core/tools/verification/verify";
import { viewOf } from "core/util/resultView";
import { estimateTokens } from "core/util/tokenEstimate";
import { v4 as uuidv4 } from "uuid";

import { IIdeMessenger } from "../context/IdeMessenger";
import { ALREADY_KNOWN, CondenseHelp } from "../redux/util/condense";
import { RECORD_START } from "../redux/util/constructMessages";
import type { ServerSupport } from "core/llm/serverSupport";
import { lastUserIndex, userMessageText } from "./agentPlan";
import { effectOf } from "./editCoordinator";
import { onRuntimeChange, peekRuntime, userTaskId } from "./agentRuntime";
import { fileFingerprint } from "./staleFileGuard";
import { answerWasLong, serverCounted, tokenFactor } from "./tokenFactor";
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
  /** Searches that are out of date, by their key. */
  earlier: Map<string, EvidenceEntry>;
  /** Results to put on the disk with the task, and those that are there. */
  toKeep: Set<string>;
  onDisk: Set<string>;
  /** The last call for notes or the plan, and the last other call before it. */
  noted?: { key: string; after?: string };
  /** A part of the task has ended since the last request. */
  partEnded?: boolean;
  /** The part under way, and where in the conversation it began. */
  part?: { id: string; from?: number };
  /** Files of other tasks that the model was told about once, by task and file. */
  toldElsewhere: Set<string>;
  /** Messages of the user as the model gets them, without the text of the listed tasks. */
  asSent: Map<string, string>;
  /** The task was just taken over: what it had read is loaded once for the request. */
  resume?: boolean;
  /** Repeats of a failed call let through because the workspace had changed, per call. */
  retried: Map<string, number>;
  /** The original request is not part of this conversation: the brief has to carry it. */
  takenOver: boolean;
  /** Several unfinished tasks fit; the user has to say which one. */
  choice?: TaskSummary[];
  /** Message in which the model was told that running a test is asked by calling the tool. */
  toldToAsk?: string;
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
  /** The record that took the place of the older conversation; it holds results, too. */
  recordId?: string;
  /** Request of the task from which on there was enough to start the change. */
  readySince?: number;
  /** By file: lines that were asked for again. */
  asked: Map<string, Set<number>>;
  /** Tokens for the conversation: without system message, rules, tools and the reserve. */
  room?: number;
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
  /** How the context of the model in use is divided up. */
  budget: ContextBudget;
  contextLength: number;
  /** The size of the last request as it was estimated here. */
  sent?: { estimated: number; counted: number };
  /** When the older conversation was replaced, and how far the task was then. */
  compactions: { request: number; done: string }[];
  /** The calls the extension made itself at the start, until the next request. */
  first?: { callIds: string[]; considered: number; at: number };
  /** Of a result that was only shown in part: the part a repetition gets. */
  nextPart: Map<string, number>;
  /** The estimate its parts were cut by: with another one they would begin somewhere else. */
  cutBy: Map<string, number>;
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
      earlier: new Map(),
      toKeep: new Set(),
      onDisk: new Set(),
      retried: new Map(),
      takenOver: false,
      inFlight: new Map(),
      visible: new Set(),
      since: new Set(),
      holders: new Map(),
      asked: new Map(),
      refs: 0,
      heads: new Map(),
      refreshed: new Map(),
      restored: new Map(),
      stuck: false,
      budget: contextBudget(),
      contextLength: 8192,
      compactions: [],
      nextPart: new Map(),
      cutBy: new Map(),
      toldElsewhere: new Set(),
      asSent: new Map(),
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
  const t = s.ledger;
  if (t?.parts) {
    advanceParts(t, Date.now());
    partChanged(s, t);
  }
  version++;
  if (s.ledger) scheduleSave(s.ledger);
  for (const l of listeners) l();
}

/** Another part is under way: what is counted for one does not count for the next. */
function partChanged(s: Session, t: TaskLedger) {
  const p = currentPart(t);
  if (s.part?.id === p?.id) return;
  const before = !!s.part;
  s.part = p && { id: p.id };
  s.readySince = undefined;
  if (before) {
    s.partEnded = true;
    s.loop = undefined;
    s.stuck = false;
    // a call that failed the same way each time is not tried again by the next one either
    s.trace = s.trace.filter((o) => o.outcome === "failed");
    if (p)
      s.trace.push({
        key: `part:${p.id}`,
        outcome: "ran",
        progress: true,
        summary: `${p.id} begins`,
      });
  }
  if (p?.text !== undefined) s.targets = taskTargets(p.text);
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
        await keepOnDisk(m, ledger);
      } catch (e) {
        console.warn("Could not save the task", e);
      }
    }
  });
  return saving;
}

/** Results of this task that may be on the disk, for whoever takes it up after a restart. */
async function keepOnDisk(m: IIdeMessenger, ledger: TaskLedger) {
  const s = [...sessions.values()].find((x) => x.ledger?.id === ledger.id);
  if (!s || s.toKeep.size === 0) return;
  const results = [...s.toKeep].flatMap((ref) => {
    const e = s.registry.byRef(ref);
    if (!e) return [];
    return [
      {
        ref,
        tool: e.tool,
        args: e.args,
        items: e.items,
        summary: e.summary,
        at: e.at,
        repo: e.repo,
        ...(e.tool === T.RunTests && {
          files: ledger.changes
            .filter((c) => c.state === "applied")
            .flatMap((c) => c.files),
        }),
      },
    ];
  });
  s.toKeep.clear();
  const res = await m.request("evidence/keep", {
    workspace: ledger.workspace,
    task: ledger.id,
    results,
  });
  if (res.status === "success")
    for (const ref of res.content?.kept ?? []) s.onDisk.add(ref);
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
  toolHealth.onCount = (sessionId, counter, n) => {
    const m = sessions.get(sessionId)?.ledger?.metrics;
    if (m) m.calls = { ...m.calls, [counter]: (m.calls?.[counter] ?? 0) + n };
  };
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
  s.part = undefined;
}

/** Another task comes with ids of its own: `E3` must not be two things. */
function forgetEvidence(s: Session) {
  s.registry.clear();
  s.holders.clear();
  s.recordId = undefined;
  s.readySince = undefined;
  s.asked.clear();
  s.nextPart.clear();
  s.cutBy.clear();
  s.earlier.clear();
  s.toKeep.clear();
  s.onDisk.clear();
  s.part = undefined;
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
  /** The tasks a message lists become a plan; needs the tool that says how each ends. */
  withItems = false,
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
  s.readySince = undefined;
  s.targets = taskTargets(text);
  // the user has spoken: what failed before may have been put right
  s.trace = s.trace.filter((o) => o.outcome !== "failed");
  s.retried.clear();
  s.choice = undefined;
  messenger ??= m;
  if (!withTask) return;

  try {
    // a run that ended with everything else is not one that was refused
    const stopped = s.ledger?.status === "interrupted";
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
          s.onDisk = await checkLedger(m, ledger, now);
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
          s.onDisk = await checkLedger(m, ledger, now);
        }
      }
      if (s.ledger) continueLedger(s.ledger, sessionId, text, now, withItems);
    } else if (choice.action === "ask") {
      leaveCurrent(s, now);
      s.ledger = undefined;
      s.choice = tasks.filter((t) => choice.ids.includes(t.id));
    }
    if (!s.ledger || choice.action === "new") {
      if (choice.action !== "ask") {
        leaveCurrent(s, now);
        const lastRef = s.ledger?.lastRef ?? s.refs;
        s.part = undefined;
        s.ledger = createLedger({
          items: withItems ? itemsToTake(text) : undefined,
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
    if (s.ledger) await settleEdits(m, s.ledger, now);
    if (s.ledger) {
      s.targets = taskTargets(
        [s.ledger.request, ...s.ledger.followUps, text].join("\n"),
      );
      s.repo ??= s.ledger.repo;
      if (userRequestedVerification(text, "tests"))
        for (const p of s.ledger.parts ?? []) p.noRun = undefined;
      else if (!stopped) noteRefusedRuns(s.ledger, history.slice(0, i));
    }
    changed(s);
    const p = s.ledger && currentPart(s.ledger);
    if (p?.text !== undefined) s.targets = taskTargets(p.text);
  } catch (e) {
    console.warn("Could not determine the task", e);
  }
}

/**
 * With a new message no edit waits for a decision any more: an open review is rejected when it is sent,
 * and what was cut off by a stop or a restart never got one. What became of it is told by the file, not
 * by the call: it is as it was when it was read, or it is not.
 */
async function settleEdits(m: IIdeMessenger, t: TaskLedger, now: number) {
  for (const c of t.changes.filter((x) => x.state === "pending")) {
    let changed = false;
    for (const file of c.files) {
      const path = normalizePathArg(file);
      const before = t.ops.findLast(
        (o) => sameFile(o.target, path) && !!o.version?.startsWith("f:"),
      )?.version;
      const { key } = await currentVersion(m, T.ReadFile, { filepath: path });
      changed ||= !!before && !!key && stored(key) !== before;
    }
    recordChange(t, { ...c, state: changed ? "applied" : "rejected" }, now);
    addEvent(
      t,
      "interrupted",
      `the edit of ${c.files.join(", ")} was cut off; ${changed ? "the file has changed since it was read" : "the file is as it was"}`,
      now,
    );
  }
}

/** A run of tests that the user has refused is not asked for again for the same task. */
function noteRefusedRuns(t: TaskLedger, history: ChatHistoryItem[]) {
  const p = currentPart(t);
  if (!p) return;
  const last = history
    .flatMap((h) => h.toolCallStates ?? [])
    .findLast((c) => c.toolCall.function?.name === T.RunTests);
  if (last?.status === "canceled") p.noRun = "the user refused the test run";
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
): Pick<CallContext, "epoch" | "callId" | "visible" | "now" | "fit"> => ({
  epoch: s.messageId ?? "",
  callId,
  visible: (id) => s.visible.has(id) || s.since.has(id),
  now,
  ...(s.budget.on("results") ? { fit: (lines) => fitting(s, lines) } : {}),
});

function fitting(s: Session, lines: string[]): number {
  let used = 0;
  for (const [i, l] of lines.entries()) {
    used += estimateTokens(`${l}\n`, tokenFactor());
    if (used > s.budget.result) return i;
  }
  return lines.length;
}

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
    // for saying what is different when it is asked for again
    if (e.tool === T.GrepSearch) s.earlier.set(e.key, e);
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
  return checkKept(m, t, now);
}

/** Compares the results on the disk with the files as they are; returns those that can be had. */
async function checkKept(
  m: IIdeMessenger,
  t: TaskLedger,
  now: number,
): Promise<Set<string>> {
  const res = await m
    .request("evidence/check", { workspace: t.workspace, task: t.id })
    .catch(() => undefined);
  const there = new Set<string>();
  if (res?.status !== "success") return there;
  for (const k of res.content ?? []) {
    const why = `${k.changed.slice(0, 2).join(" and ")} changed`;
    for (const v of t.verifications)
      if (v.ref === k.ref && k.standing === "changed") v.stale = why;
    const o = t.ops.find((x) => x.ref === k.ref);
    if (!o || o.stale) continue;
    if (k.standing === "changed") invalidateOp(t, o.key, why, now);
    else {
      there.add(k.ref);
      if (k.standing === "same") o.unchecked = undefined;
    }
  }
  return there;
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
  /** The same search before files changed, still in front of the model. */
  was?: Pick<EvidenceEntry, "ref" | "items">;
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
  // the list that is on the disk is that of a part that is done
  const part = currentPart(t);
  const fresh = !!part && t.steps.length === 0 && t.parts![0] !== part;
  if (fresh && !Array.isArray(args?.steps) && !Array.isArray(args?.parts))
    return {
      action: "refuse",
      message: itemized(t)
        ? `Those were the steps of a task that has ended. ${nextStep(t)}`
        : `The plan is that of a finished part. Send steps for ${part.id} "${part.title}".`,
    };
  const open: string[] = [];
  const check = (item: any, text: string | undefined) => {
    if (normalizeStatus(item?.status) !== "done" || !text) return item;
    if (!fresh && plan.some((p) => p.text === text && p.status === "done"))
      return item;
    const problem = stepProblem(t, text);
    if (!problem) return item;
    open.push(`"${text.slice(0, 80)}": ${problem}`);
    return { ...item, status: "in_progress" };
  };
  const next = { ...args };
  if (Array.isArray(args?.steps))
    next.steps = args.steps.map((x: any) => {
      const step = typeof x === "string" ? { text: x } : x;
      return check(
        // a step that is called as one of the last part is not done because that was
        fresh && !normalizeStatus(step?.status)
          ? { ...step, status: "pending" }
          : step,
        step?.text && String(step.text),
      );
    });
  if (Array.isArray(args?.set))
    next.set = args.set.map((x: any) =>
      check(
        x,
        plan[Number(x?.step) - 1]?.text ??
          (next.steps?.[Number(x?.step) - 1]?.text as string | undefined),
      ),
    );
  return open.length === 0
    ? { action: "run", ...(fresh && { args: next }) }
    : {
        action: "run",
        args: next,
        note: `[Not marked done, because nothing shows it yet: ${open.join("; ")}. Do it, then update the plan.]`,
      };
}

const jsonOf = (x: unknown) => {
  if (typeof x !== "string") return x;
  try {
    return JSON.parse(x);
  } catch {
    return undefined;
  }
};
const said = (name: string, content: string): ToolDecision => ({
  action: "answer",
  output: [{ name, description: "", content, hidden: true }],
});
/** What the calls of the extension itself begin with, see `firstLook` and `ownCalls`. */
const FIRST_CALL = "first_";

/**
 * A call of update_plan. What it says about a task of the list is compared with what was executed, and
 * the list decides what is next; none of that needs the plan on the disk. Steps are checked as before.
 */
function planCall(s: Session, call: ToolCallState): ToolDecision {
  const args = call.parsedArgs ?? {};
  const t = s.ledger;
  if (!t?.parts && !args.item) return provenPlan(s, args);
  if (!t) return provenPlan(s, args);
  const list = itemized(t);
  if (list && call.toolCallId.startsWith(FIRST_CALL))
    return said("Plan", planCreated(t));
  const now = Date.now();
  const p = currentPart(t);
  const noTests =
    p?.noRun ??
    (testsUnwanted(t) ? "the user does not want tests to be run" : undefined);

  const settle = (item: ItemUpdate): ToolDecision => {
    const res = settleItem(t, item, now, noTests);
    changed(s);
    if ("problem" in res) return { action: "refuse", message: res.problem };
    void flushTasks();
    return said("Task", res.text);
  };
  const item = jsonOf(args.item);
  if (item && typeof item === "object") return settle(item as ItemUpdate);

  if (list && Array.isArray(args.parts) && !Array.isArray(args.steps)) {
    setParts(t, args.parts.map(String), now);
    changed(s);
    return said("Plan", planCreated(t));
  }
  if (!list) return provenPlan(s, args);
  // a blocked step blocks its task, not the others
  const stops = [
    ...(Array.isArray(args.set) ? args.set : []),
    ...(Array.isArray(args.steps) ? args.steps : []),
  ].find((x: any) => normalizeStatus(x?.status) === "blocked" && x?.note);
  if (stops && p)
    return settle({ status: "blocked", note: stops.note, needs: stops.note });
  // "step 2 is done" without any steps can only mean the task itself
  if (
    Array.isArray(args.set) &&
    !Array.isArray(args.steps) &&
    !t.steps.some((x) => x.state !== "superseded")
  ) {
    const last = args.set.at(-1);
    return p && normalizeStatus(last?.status) === "done"
      ? settle({ status: "done", note: last.note })
      : said(
          "Plan",
          `${p?.id ?? "The list"} has no steps${p ? ", and needs none" : ""}. ${nextStep(t)}`,
        );
  }
  // the list once more as steps: it is there already
  const named = (Array.isArray(args.steps) ? args.steps : []).filter((x: any) =>
    t.parts!.some((q) => q !== p && mentions(String(x?.text ?? x), q.id)),
  );
  if (named.length >= 2)
    return said(
      "Plan",
      `The tasks are planned already, and one is worked on at a time. steps are only for ${p?.id ?? "the task under way"}, if it needs any. ${nextStep(t)}`,
    );
  return provenPlan(s, args);
}

/**
 * A question belongs to the task under way. As long as another one can be done, that task steps aside
 * with it, and the user is asked when nothing else is left.
 */
function questionCall(s: Session, args: any): ToolDecision | undefined {
  const t = s.ledger;
  const p = t && currentPart(t);
  const questions = normalizeQuestions(args?.questions);
  if (!t || !p || !itemized(t) || !nextPart(t) || questions.length === 0)
    return undefined;
  setAside(
    t,
    {
      why: questions.map((q) => q.question).join(" "),
      needs: "an answer of the user",
      questions: questions.map((q) => ({
        question: q.question,
        ...(q.options.length > 0 && { options: q.options }),
        ...(q.multiple && { multiple: true }),
      })),
    },
    Date.now(),
  );
  changed(s);
  void flushTasks();
  return said(
    "Question",
    `Noted for ${p.id}. The user is asked when nothing else can be done, so that the other tasks go on. ${nextStep(t)}`,
  );
}

/**
 * Calls the extension makes itself because nothing has to be decided: the questions of blocked tasks
 * once nothing else is left, and the note that a task is done when the model ends its answer with the
 * work done, tested, and that note missing.
 */
export function ownCalls(
  sessionId: string,
  /** What the model has said, if it has just ended its answer. */
  answer?: string,
): ToolCallDelta[] | undefined {
  const s = sessions.get(sessionId);
  const t = s?.ledger;
  if (!s || !t || !itemized(t)) return undefined;
  const call = (name: string, args: unknown, id: string) => ({
    id,
    type: "function" as const,
    function: { name, arguments: JSON.stringify(args) },
  });
  const p = currentPart(t);
  if (p) {
    if (
      answer === undefined ||
      stageOfPart(t, p) !== "verified" ||
      t.steps.some((x) => x.state === "pending" || x.state === "in_progress") ||
      t.changes.some((c) => c.state === "pending")
    )
      return undefined;
    const note = answer
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 300);
    return [
      call(
        T.UpdatePlan,
        { item: { id: p.id, status: "done", note } },
        `own_${uuidv4()}`,
      ),
    ];
  }
  const due = questionsDue(t).slice(0, 3);
  if (due.length === 0 || nextPart(t)) return undefined;
  for (const q of due) {
    const b = t.parts!.find((x) => x.id === q.id)?.blocker;
    if (b) b.asked = true;
  }
  changed(s);
  return [
    call(
      T.AskUser,
      {
        questions: due.map(({ id, question, options, multiple }) => ({
          question: `${id}: ${question}`,
          ...(options && { options }),
          ...(multiple && { multiple }),
        })),
      },
      `own_${uuidv4()}`,
    ),
  ];
}

/** The user has answered a question: it is kept with the task it is about, and not asked again. */
export function questionsAnswered(
  sessionId: string,
  questions: { question: string }[],
  answers: string[],
) {
  const s = sessions.get(sessionId);
  const t = s?.ledger;
  if (!s || !t?.parts || !itemized(t)) return;
  const p = currentPart(t);
  const now = Date.now();
  answered(
    t,
    questions.flatMap((q, i) => {
      const about =
        t.parts!.find((x) => q.question.startsWith(`${x.id}: `)) ?? p;
      return about
        ? [
            {
              id: about.id,
              text: `${q.question.replace(`${about.id}: `, "")} The user: ${answers[i] ?? "no answer"}`,
            },
          ]
        : [];
    }),
    now,
  );
  changed(s);
  void flushTasks();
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
  for (const text of texts(args?.dead_ends))
    addFinding(t, { kind: "failed-approach", text }, now);
  const [next] = texts(args?.remaining);
  if (next) t.intention = next.slice(0, 200);
  if (args?.unknowns !== undefined) setUnknowns(t, texts(args.unknowns), now);
  // the same conclusion written down again is not a step forward
  const said =
    args?.findings ?? args?.hypotheses ?? args?.decisions ?? args?.dead_ends;
  if (said && JSON.stringify(t.findings) !== before)
    push(
      s,
      {
        key: `save_task_state:${t.lastFinding}`,
        outcome: "ran",
        // what rests on nothing that was looked at is no step forward
        progress: t.findings.some(
          (f) => !before.includes(JSON.stringify(f.text)) && !!f.refs?.length,
        ),
        summary: "wrote down a conclusion",
      },
      now,
    );
  else if (said)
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

/** `review` and `facts` of get_task_state. */
function notes(t: TaskLedger, args: any): string | undefined {
  if (args.review) {
    const want = String(args.review).trim();
    const r =
      t.reviews.find((x) => x.id === want.toUpperCase()) ?? reviewOf(t, want);
    return r
      ? `${showReview(t, r, true)}\nThis is a guide, not the source: read_file with startLine/endLine gives the lines.`
      : `Nothing is known about ${want}. Known files: ${t.reviews.map((x) => `${x.id} ${x.path}`).join(", ") || "none"}.`;
  }
  if (args.facts) {
    const found = findFindings(t, String(args.facts)).slice(0, 15);
    return found.length
      ? found.map(showFinding).join("\n")
      : `No finding has "${args.facts}".`;
  }
  return undefined;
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
const ago = (ms: number) =>
  ms < 5_400_000
    ? `${Math.max(1, Math.round(ms / 60_000))} minutes`
    : ms < 172_800_000
      ? `${Math.round(ms / 3_600_000)} hours`
      : `${Math.round(ms / 86_400_000)} days`;

/** A result from before the restart, if what it depends on has not changed. */
async function fromDisk(
  m: IIdeMessenger,
  s: Session,
  ref: string,
): Promise<EvidenceEntry | undefined> {
  const t = s.ledger;
  if (!t || !s.budget.on("keep") || !t.ops.some((o) => o.ref === ref))
    return undefined;
  const res = await m
    .request("evidence/load", { workspace: t.workspace, task: t.id, ref })
    .catch(() => undefined);
  const kept = res?.status === "success" ? res.content : undefined;
  if (!kept) return undefined;
  if (kept.standing === "changed") {
    const op = t.ops.find((o) => o.ref === ref)!;
    invalidateOp(
      t,
      op.key,
      `${kept.changed.slice(0, 2).join(" and ")} changed`,
      Date.now(),
    );
    return undefined;
  }
  const standing = {
    same: "what it depends on has not changed since",
    "its-files":
      "the files in it have not changed since; whether other files belong in it now was not checked",
    unknown: "whether it still holds was not checked",
  }[kept.standing];
  const note = `[${ref} was collected ${ago(Date.now() - kept.at)} ago, before a restart; ${standing}. refresh="<why>" makes the call again.]`;
  s.registry.record(
    kept.tool,
    kept.args,
    undefined,
    withNote(kept.items, note),
    {
      epoch: s.messageId ?? "",
      now: kept.at,
      ref,
      repo: kept.repo,
    },
  );
  return s.registry.byRef(ref);
}

async function evidenceById(
  m: IIdeMessenger,
  s: Session,
  call: ToolCallState,
  now: number,
): Promise<ToolDecision> {
  const args = call.parsedArgs ?? {};
  const ref = String(args.evidence).trim().toUpperCase();
  await refresh(m, s);
  const entry = s.registry.byRef(ref) ?? (await fromDisk(m, s, ref));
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
          inBudget(
            s,
            entry.tool,
            s.registry.get(entry.tool, entry.args)?.ref ?? ref,
            res.content.contextItems,
          ),
          `[${s.registry.get(entry.tool, entry.args)?.ref ?? ref}: collected again (${why.slice(0, 120)}). ${novel ? "It is different from before." : "It is the same as before."}]`,
        ),
      };
    }
  }
  const find = String(args.find ?? "").trim();
  const part = Number(args.part) || undefined;
  if ((find || part) && s.budget.on("results")) {
    // a part of a kept result is new to the model the first time it is asked for
    const key = `${ref}:${find || part}`;
    const output = inBudget(
      s,
      entry.tool,
      ref,
      entry.items,
      find ? { find } : { part },
    );
    const nothing =
      s.trace.some((o) => o.key === key) ||
      renderContextItems(output).includes(`("${find}" is not in this result)`);
    push(
      s,
      {
        key,
        outcome: "reused",
        progress: !nothing,
        summary: `${find ? `"${find.slice(0, 40)}"` : `part ${part}`} of ${ref}`,
      },
      now,
    );
    if (s.ledger) recordRepeat(s.ledger, entry.key, "reused", now);
    changed(s);
    return { action: "answer", output };
  }
  const given = s.registry.give(entry, callContext(s, call.toolCallId, now));
  return known(s, call, entry.tool, entry.key, given, now) ?? { action: "run" };
}

/** Tools whose results core has fitted to the budget already, with line numbers that count. */
const FITTED = new Set<string>([
  T.ReadFile,
  T.ReadFileRange,
  T.ReadSymbol,
  T.FileOutline,
  T.ReadCurrentlyOpenFile,
]);

/**
 * What the model gets of a result: every result enters the conversation through here. The complete
 * one is in the registry under `ref`; if there is more of it than fits, asking again gets the next
 * part instead of the same one.
 */
function inBudget(
  s: Session,
  tool: string,
  ref: string | undefined,
  items: ContextItem[],
  more: { part?: number; find?: string } = {},
): ContextItem[] {
  if (!s.budget.on("results") || items.length === 0) return items;
  if (FITTED.has(tool) && more.part === undefined && !more.find) return items;
  const factor = (ref && s.cutBy.get(ref)) || tokenFactor();
  if (ref) s.cutBy.set(ref, factor);
  const view = viewOf(tool, items, {
    budget: s.budget.result,
    factor,
    ref,
    byId: !!s.ledger,
    targets: s.targets,
    ...more,
  });
  if (ref && !more.find) {
    if (view.status === "partial") s.nextPart.set(ref, (more.part ?? 1) + 1);
    else s.nextPart.delete(ref);
  }
  if (view.status === "partial" && s.ledger && !more.find)
    s.ledger.metrics.capped += Math.max(0, view.fullTokens - view.tokens);
  const op = s.ledger?.ops.find((o) => o.ref === ref);
  if (op) op.partial = view.status === "partial" || undefined;
  return view.items;
}

/** A message that is no result (an error, an answer of a tool that failed), within the budget. */
export function boundMessage(sessionId: string, text: string): string {
  const s = sessions.get(sessionId);
  if (!s?.budget.on("results")) return text;
  return viewOf(
    T.RunTerminalCommand,
    [{ name: "", description: "", content: text }],
    { budget: Math.round(s.budget.result / 2), factor: tokenFactor() },
  ).items[0].content;
}

/** Called before the first step of a request with the model that will answer it. */
export function useBudget(
  sessionId: string,
  budget: ContextBudget,
  contextLength: number,
) {
  Object.assign(sessionFor(sessionId), { budget, contextLength });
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
  noteAsked(s, tool, call.parsedArgs, d.summary);
  const since = d.survived?.length
    ? `Changed since, without touching it: ${d.survived.join(", ")}.`
    : "Nothing it depends on has changed since.";
  if (d.action === "reuse") {
    if (!d.partOf) hold(s, d.ref, call.toolCallId);
    repeated(s, key, d.partOf ? "referred" : "reused", d.summary, now);
    s.nextPart.delete(d.ref);
    return {
      action: "answer",
      output: withNote(
        inBudget(s, tool, d.partOf ? undefined : d.ref, d.items),
        `[${d.ref}: collected earlier, so nothing was run. ${d.summary}. ${since}]`,
      ),
    };
  }
  // only a part of it is above: what was not shown yet is no repetition
  const part = s.budget.on("repeats") ? s.nextPart.get(d.ref) : undefined;
  if (part !== undefined) {
    const items = inBudget(s, tool, d.ref, d.items, { part });
    const last = !/part=\d+/.test(renderContextItems(items));
    if (last) s.nextPart.set(d.ref, 1);
    if (d.times <= MAX_PARTS) {
      if (s.ledger) recordRepeat(s.ledger, key, "reused", now);
      changed(s);
      return {
        action: "answer",
        output: withNote(
          items,
          `[${d.ref}: only a part of this result was shown so far. This is the next one; nothing was run. ${since}]`,
        ),
      };
    }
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
            : `${d.ref}: this was collected already and is ${s.recordId && s.holders.get(d.ref)?.has(s.recordId) ? "in the record at the beginning" : "above"} in this conversation, so nothing was run. ${d.summary}. ${since}${lines ? `\nLines of it that matter for the task:\n${lines}` : ""}`,
      },
    ],
  };
}

/** Blocks that were asked for again: they stay when a record has no room for whole files. */
function noteAsked(s: Session, tool: string, args: any, summary: string) {
  const at = /^read_/.test(tool) && /lines (\d+)-(\d+)/.exec(summary);
  if (!at || !args?.filepath) return;
  const [from, to] = [Number(at[1]), Number(at[2])];
  if (to - from >= BLOCK_LINES) return;
  const path = normalizePathArg(String(args.filepath));
  const lines = s.asked.get(path) ?? new Set<number>();
  for (let l = from; l <= to; l++) lines.add(l);
  s.asked.set(path, lines);
}
const BLOCK_LINES = 60;

/** So many further parts of one result are handed out for the same call in a row. */
const MAX_PARTS = 4;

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
  if (s.ledger && KEPT_ON_DISK.has(tool) && s.budget.on("keep")) {
    s.toKeep.add(ref);
    scheduleSave(s.ledger);
  }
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

const filesOf = (call: ToolCallState): string[] => {
  const name = call.toolCall.function.name;
  const args = call.parsedArgs ?? {};
  const edited = editedPathsOf(name, args);
  return (
    edited.length > 0
      ? edited
      : /^(read_|file_outline)/.test(name) && args.filepath
        ? [String(args.filepath)]
        : []
  ).map(normalizePathArg);
};

/**
 * A call that is about another task of the list. An edit is held up once: it may be needed for this
 * task as well, and then the same call goes through. A read is only held up when one answer reaches for
 * the files of several other tasks, which is how all of them get opened before any is begun.
 */
function otherTask(
  s: Session,
  history: ChatHistoryItem[],
  call: ToolCallState,
): string | undefined {
  const t = s.ledger;
  const p = t && currentPart(t);
  if (!t || !p || !itemized(t) || call.toolCallId.startsWith(FIRST_CALL))
    return undefined;
  const edit = isEditing(call.toolCall.function.name);
  const key = (f: string) => `${p.id}|${edit ? "edit" : "read"}|${f}`;
  const others = filesOf(call).flatMap((f) => {
    const x = belongsElsewhere(t, f);
    return x && !s.toldElsewhere.has(key(f)) ? [{ f, x }] : [];
  });
  if (others.length === 0) return undefined;
  if (!edit) {
    const states =
      history.findLast((h) =>
        h.toolCallStates?.some((c) => c.toolCallId === call.toolCallId),
      )?.toolCallStates ?? [];
    const about = new Set(
      states.flatMap((c) =>
        filesOf(c).flatMap((f) => belongsElsewhere(t, f)?.id ?? []),
      ),
    );
    if (about.size < 2) return undefined;
  }
  for (const { f } of others) s.toldElsewhere.add(key(f));
  const { f, x } = others[0];
  return `Not ${edit ? "changed" : "read"}: ${f} is what ${x.id} is about ("${x.title.slice(0, 80)}"), and ${p.id} is under way. ${x.id} gets its turn. If ${p.id} itself needs this, send the same call again.`;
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
    const item = s.ledger && showItem(s.ledger, String(args.evidence ?? ""));
    if (item) return ticket(said("Task", item));
    if (args.evidence) return ticket(await evidenceById(m, s, call, startedAt));
    const noted = s.ledger && notes(s.ledger, args);
    if (noted)
      return ticket({
        action: "answer",
        output: [{ name: "Task state", description: "", content: noted }],
      });
    await flushTasks();
  }
  if (tool === T.UpdatePlan) return ticket(planCall(s, call));
  if (tool === T.AskUser)
    return ticket(questionCall(s, args) ?? { action: "run" });
  if (BOOKKEEPING.has(tool)) return ticket({ action: "run" });
  const elsewhere = otherTask(s, history, call);
  if (elsewhere) return ticket({ action: "refuse", message: elsewhere });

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
  // a later step of the workflow needs the result itself, not a reference to where it was shown
  if (isWorkflowCall(call.toolCallId)) return ticket(run, v, done);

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
  const steps =
    s.ledger && s.budget.on("watchdog") ? stepsSinceReady(s, s.ledger) : 0;
  const problem =
    s.ledger &&
    !s.wantsFresh &&
    (steps >= READY.refuse
      ? `Not run: ${steps} steps since there was enough to start, and nothing is written yet. ${DECIDE} What was read already can still be asked for.`
      : lookupProblem(s.ledger, tool));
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
  const old = s.earlier.get(key);
  s.earlier.delete(key);
  return {
    ...ticket(run, v, done),
    ...(old?.callId && context.visible!(old.callId) && { was: old }),
  };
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
  const limit = s.budget.on("watchdog")
    ? Math.max(GIVE_UP_LIMIT, s.budget.watchdog + 3)
    : GIVE_UP_LIMIT;
  if (idleTail(s.trace).length >= limit && !stepsAside(s)) s.stuck = true;
}

/** Calls that bring nothing end the task they are for; the others of the list go on. */
function stepsAside(s: Session): boolean {
  const t = s.ledger;
  if (!t || !itemized(t) || !currentPart(t)) return false;
  const idle = idleTail(s.trace);
  setAside(
    t,
    {
      why: `${idle.length} calls in a row brought nothing new, the last ones: ${[
        ...new Set(idle.slice(-3).map((o) => o.summary)),
      ].join("; ")}`,
      needs: "a hint where the cause is, or another way to do it",
    },
    Date.now(),
    "failed",
  );
  partChanged(s, t);
  return canGoOn(t);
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
/** A failure on the record: never kept as a result, so the same call may be made again. */
function noteFailure(
  s: Session,
  call: ToolCallState,
  key: string,
  error: string,
  ms: number,
  now: number,
) {
  const tool = call.toolCall.function.name;
  const target = targetOf(tool, call.parsedArgs ?? {});
  const op: OpTrace = {
    key,
    outcome: "failed",
    progress: false,
    error: error.slice(0, 200),
    summary: `${tool} ${target} failed: ${error.slice(0, 120)}`,
    callId: call.toolCallId,
  };
  push(s, op, now);
  if (messenger) void worldOf(messenger).then((world) => (op.world = world));
  const t = s.ledger;
  if (t) {
    const [summary] = error.split("\n");
    recordOp(
      t,
      { key, tool, target, status: "failed", summary, novel: false, ms },
      now,
    );
    addFailure(t, `${tool} ${target}: ${summary}`);
  }
  changed(s);
}

/**
 * A call whose arguments did not hold: it never ran, but it is a failure like any other. Not
 * counted, the same broken call could be repeated for as long as the model likes.
 */
/**
 * Notes and the plan are no work on the task, so they do not count as calls that brought nothing. But
 * the same one again, with nothing in between, is going in circles like any other.
 */
function noteAgain(s: Session, call: ToolCallState) {
  const tool = call.toolCall.function.name;
  const last = s.trace.at(-1)?.callId;
  const key = `${tool} ${JSON.stringify(call.parsedArgs ?? {})}`;
  const again = s.noted?.key === key && s.noted.after === last;
  if (again)
    push(
      s,
      {
        key,
        outcome: "ran",
        progress: false,
        callId: call.toolCallId,
        summary: `${tool} with the same content again`,
      },
      Date.now(),
    );
  s.noted = { key, after: s.trace.at(-1)?.callId };
}

/** What the user asked for in this task before the latest message, the latest first. */
export function earlierRequests(sessionId: string): string[] {
  const t = sessions.get(sessionId)?.ledger;
  return t ? [...t.followUps].reverse().concat(t.request) : [];
}

export function failedBeforeRun(
  sessionId: string,
  call: ToolCallState,
  error: string,
) {
  const tool = call.toolCall.function.name;
  const s = sessionFor(sessionId);
  if (BOOKKEEPING.has(tool)) return noteAgain(s, call);
  const key = operationKey(tool, call.parsedArgs ?? {});
  noteFailure(s, call, key, error, 0, Date.now());
}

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
  if (BOOKKEEPING.has(tool)) noteAgain(s, call);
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
  if (
    tool === T.UpdatePlan &&
    !error &&
    s.ledger &&
    Array.isArray(args.parts)
  ) {
    setParts(s.ledger, args.parts.map(String), now);
    changed(s);
  }
  // the same words can be the plan of the next part
  if (tool === T.UpdatePlan && !error && s.ledger?.steps.length === 0)
    s.planSeen = undefined;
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
    noteFailure(s, call, key, error, ms, now);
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

  const content = stripAnsi(renderContextItems(items));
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
  const compared =
    ticket.was &&
    s.budget.on("repeats") &&
    complete.length === 1 &&
    comparedWith(
      renderContextItems(ticket.was.items),
      complete[0].content,
      ticket.was.ref,
    );
  if (compared && estimateTokens(compared, tokenFactor()) < s.budget.result) {
    // only a part of it is in the conversation
    const entry = s.registry.byRef(ref);
    if (entry) entry.callId = undefined;
    s.holders.delete(ref);
    items = [
      {
        ...complete[0],
        content: `${compared}\n[All of it: get_task_state evidence="${ref}"]`,
      },
    ];
  } else items = inBudget(s, tool, ref, items);
  const mixed = git && gitConsistency(s, git, ref, !!args.repo, now);
  if (mixed) items = withNote(items, mixed);
  if (ticket.decision.note) items = withNote(items, ticket.decision.note);

  const verification = verificationIn(tool, args, content, complete);
  push(
    s,
    { key, outcome: "ran", progress: novel || !!verification, summary },
    now,
  );
  const seen = readRange(complete);
  if (t && s.budget.on("reviews") && /^read_|^file_outline/.test(tool)) {
    const path =
      seen?.path ??
      (complete[0]?.description?.startsWith("Outline of ")
        ? complete[0].description.slice("Outline of ".length)
        : undefined);
    if (path) {
      const review = recordReview(
        t,
        { ...seen, path, text: content, ref },
        [...(s.targets?.names ?? []), ...(s.targets?.words ?? [])],
        now,
      );
      // an outline is where the next place to read is chosen: say what was read already
      if (!seen && review.read.length > 0)
        items = [
          ...items,
          {
            name: "Known about the file",
            description: "",
            hidden: true,
            content: `[Known from this task: ${showReview(t, review)}]`,
          },
        ];
    }
  }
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
      recordVerification(t, { op: call.toolCallId, ref, ...verification }, now);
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
  if (t) {
    const op = t.ops.find((o) => o.ref === ref);
    if (op) op.partial = s.nextPart.has(ref) || undefined;
    if (op?.partial)
      toolHealth.facts(sessionId, call.toolCallId, { partial: true });
    // the first result needs no name: there is nothing to tell it from
    if (
      s.budget.on("results") &&
      t.ops.length >= BRIEF_FROM_OPS &&
      !/\bE\d+:/.test(items.at(-1)?.content ?? "")
    )
      items = [
        ...items,
        {
          name: "Result id",
          description: "",
          hidden: true,
          content: `[${ref}]`,
        },
      ];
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

function verificationIn(
  tool: string,
  args: any,
  content: string,
  items: ContextItem[],
) {
  if (tool === T.RunTerminalCommand) {
    const command = String(args?.command ?? "");
    // behind a pipe the exit code is that of `tail` or `grep`, not of the tests
    const status = /\|/.test(command.replace(/\|\|/g, ""))
      ? ""
      : items.map((i) => (i as { status?: string }).status ?? "").join("\n");
    return verificationOf(command, `${content}\n${status}`);
  }
  if ((tool !== T.RunTests && tool !== T.RunChecks) || args?.logId)
    return undefined;
  const run = items.find((i) => i.testResult)?.testResult;
  if (run)
    return {
      kind: "tests" as const,
      label: run.command,
      // decided by the exit code (see core/tools/verification/testResult.ts)
      passed: run.status === "passed",
      ...(["passed", "failed", "timed_out"].includes(run.status)
        ? {}
        : { unclear: true }),
      summary: summaryOf(run),
    };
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
  const there = await checkLedger(messenger, ledger, now);
  if (s.ledger) {
    setLedgerStatus(s.ledger, "abandoned", now);
    scheduleSave(s.ledger);
  }
  s.ledger = ledger;
  forgetEvidence(s);
  s.onDisk = there;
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
  if (s.stuck && !done && reason === "idle" && !t.blocker && !itemized(t)) {
    const idle = idleTail(s.trace);
    t.blocker =
      `${idle.length} calls in a row brought nothing new, the last ones: ${[
        ...new Set(idle.slice(-3).map((o) => o.summary)),
      ].join("; ")}`.slice(0, 300);
    addEvent(t, "blocked", t.blocker, Date.now());
  }
  const left = itemized(t) && !canGoOn(t) ? unresolved(t) : [];
  const status: LedgerStatus =
    reason === "approval"
      ? "waiting"
      : done
        ? "completed"
        : left.length > 0 && left.every((p) => p.state === "failed")
          ? "failed"
          : t.blocker || left.length > 0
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
  const p = currentPart(t);
  if (p) p.looked = true;
  const behind = new Set(
    (t.parts ?? []).flatMap((p) => p.handoff?.changed.map((c) => c.file) ?? []),
  );
  for (const o of [...(itemized(t) ? partView(t) : t).ops].reverse()) {
    const r = /(?:^| in )(\S+) lines (\d+)-(\d+)(?: of (\d+))?/.exec(o.summary);
    if (o.status !== "ok" || !/^read_(file|symbol)/.test(o.tool) || !r)
      continue;
    // the work on it is over, its handoff says what was done
    if (behind.has(r[1]) && o.at < (currentPart(t)?.startedAt ?? 0)) continue;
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
      const range = readRange(items);
      if (range && s.budget.on("reviews"))
        recordReview(
          t,
          { ...range, text: content, ref },
          s.targets?.words ?? [],
          Date.now(),
        );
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
/**
 * Steps of the model since there was enough to start. "Name the one thing that is missing" is no good
 * as a hint: a model that is unsure names one with every step.
 */
const READY = { note: 5, decide: 14, firm: 24, refuse: 34 };
function stepsSinceReady(s: Session, all: TaskLedger): number {
  const t = partView(all);
  if (!readyToImplement(t) || t.changes.some((c) => c.state === "applied")) {
    s.readySince = undefined;
    return 0;
  }
  s.readySince ??= t.metrics.requests;
  return t.metrics.requests - s.readySince;
}
const DECIDE =
  "Do not go through the same question again. Decide now, one of two: (1) make the change with your best reading of the request and say in the final answer what you assumed; (2) if the request contradicts the code, so that two different changes are possible, ask the user once with ask_user and name both.";

// ------------------------------------------- what the model really gets to see

/** Which results the next request will contain in full, and which it will not. */
function whereRefsAre(
  s: Session,
  history: ChatHistoryItem[],
  replaced: ReadonlyMap<string, string>,
): { hidden: string[]; present: Set<string> } {
  const from = history.findLastIndex((h) => h.conversationSummary) + 1;
  const there = new Set(
    history
      .slice(from)
      .flatMap((h) => (h.toolCallStates ?? []).map((c) => c.toolCallId))
      .filter((id) => !replaced.has(id)),
  );
  const hidden: string[] = [];
  const present = new Set<string>();
  for (const [ref, ids] of s.holders) {
    if (
      [...ids].some(
        (id) =>
          there.has(id) || isResumed(id) || (from > 0 && id === s.recordId),
      )
    )
      present.add(ref);
    else if (s.registry.byRef(ref)) hidden.push(ref);
  }
  for (const ref of s.onDisk)
    if (!present.has(ref) && !hidden.includes(ref)) hidden.push(ref);
  return { hidden, present };
}
const isResumed = (callId: string) => callId.startsWith("resume-");
const isRecord = (callId: string) => callId.startsWith("record-");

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
  /** The state was sent as a message of its own, see statePlace.ts. */
  stateApart?: boolean;
  trimmed: boolean;
  /** Version of the task state it was sent with. */
  state?: number;
  /** Where the tokens are (estimated). */
  parts?: { system: number; tools: number; results: number; state: number };
  /** As the server counted it, where it does; and what it did not have to process again. */
  served?: {
    tokens: number;
    cached?: number;
    firstTokenMs: number;
    written?: { tokens: number; ms: number };
    /** The answer ended because nothing more fitted into the context. */
    full?: boolean;
  };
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
  sent: { tools?: unknown[]; counted: number; stateApart?: boolean } = {
    counted: 0,
  },
): void {
  const s = sessions.get(sessionId);
  if (!s) return;
  noteFirstCalls(s);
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
  if (s.recordId && text.includes(`[${s.recordId}]`)) s.visible.add(s.recordId);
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
      itemized(t) ||
      messages.some((m) =>
        renderChatMessage(m).includes(t.request.slice(0, 60)),
      ),
    hasTaskState: [last, messages[0]].some(
      (m) => !!m && renderChatMessage(m).includes(TASK_BRIEF_HEADER),
    ),
    stateApart: sent.stateApart,
    trimmed: about.trimmed,
  };
  shape.state = t?.rev;
  const estimate = (x: string) => estimateTokens(x);
  const parts = { system: 0, tools: 0, results: 0, state: 0 };
  let all = 0;
  for (const m of messages) {
    const body = renderChatMessage(m);
    const at = body.indexOf(TASK_BRIEF_HEADER);
    const own = at >= 0 && m === last ? body.slice(0, at) : body;
    const size = estimate(own);
    all += size;
    if (own !== body) parts.state = estimate(body.slice(at));
    if (m.role === "system") parts.system += size;
    if (m.role === "tool") parts.results += size;
    if (m.role === "assistant" && m.toolCalls?.length)
      all += estimate(JSON.stringify(m.toolCalls));
  }
  parts.tools = sent.tools?.length ? toolTokens(sent.tools) : 0;
  shape.parts = parts;
  s.sent = {
    estimated: all + parts.state + parts.tools,
    counted: sent.counted,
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

/** The tools are the same objects from step to step. */
const measuredTools = new WeakMap<object, number>();
/** Tools that were left out for room, by session. */
const offered = new Map<string, { left: string[] }>();

/** The tools of a request; the same ones for the whole conversation (see core/util/toolBudget.ts). */
export function offeredTools(
  sessionId: string,
  history: ChatHistoryItem[],
  tools: Tool[],
  /** Missing where neither the config nor the server says it: then nothing is left out on a guess. */
  context: number | undefined,
): Tool[] {
  if (tools.length === 0) return tools;
  const request = history
    .filter((h) => h.message.role === "user")
    .map((h) => renderChatMessage(h.message))
    .join("\n");
  const calls = history.flatMap((h) => h.toolCallStates ?? []);
  const used = new Set([
    ...calls.map((c) => c.toolCall.function.name),
    // the way for the model to get at tools that are not in the list: exactly those that the answer named
    ...calls
      .filter((c) => c.toolCall.function.name === T.FindCapabilities)
      .flatMap((c) => toolsAsked(c.parsedArgs)),
    // rows that are kept as a dataset are there to be worked on
    ...(calls.some(
      (c) => c.toolCall.function.name === T.DbQuery && c.parsedArgs?.save_as,
    )
      ? DATA_TOOL_NAMES
      : []),
  ]);
  const before = offered.get(sessionId);
  let list: Tool[];
  let left: string[];
  if (before) {
    // counts get better from step to step; that must not change the beginning of the request
    left = before.left.filter((n) => !used.has(n) && !isAskedFor(n, request));
    list = tools.filter((t) => !left.includes(t.function.name));
  } else
    ({ tools: list, left } = toolsThatFit(
      tools,
      context ?? Infinity,
      (some) => toolTokens(some) * tokenFactor(),
      request,
      used,
    ));
  offered.set(sessionId, { left });
  return list;
}

export function toolTokens(tools: unknown[]): number {
  let n = 0;
  for (const tool of tools as { function: object }[]) {
    let size = measuredTools.get(tool.function);
    if (size === undefined) {
      size = estimateTokens(JSON.stringify(tool.function));
      measuredTools.set(tool.function, size);
    }
    n += size;
  }
  return n;
}

/** What the server said about the last request: the only source for what it took from its cache. */
export function serverAnswered(
  sessionId: string,
  tokens: number,
  cached: number | undefined,
  firstTokenMs: number,
) {
  const s = sessions.get(sessionId);
  const shape = shapes.get(sessionId)?.at(-1);
  if (!s || !shape || !(tokens > 0)) return;
  shape.served = { tokens, cached, firstTokenMs: Math.round(firstTokenMs) };
  if (s.sent) serverCounted(s.sent, tokens);
  const t = s.ledger;
  if (!t) return;
  t.metrics.promptTokens += tokens;
  if (cached !== undefined) t.metrics.cachedTokens += cached;
}

export function serverWrote(sessionId: string, tokens: number, ms: number) {
  const s = sessions.get(sessionId);
  const served = shapes.get(sessionId)?.at(-1)?.served;
  if (!s || !served || !(ms > 0)) return;
  served.written = { tokens, ms: Math.round(ms) };
  answerWasLong(tokens);
  // nothing fits behind it: the answer was cut off, not ended
  served.full = served.tokens + tokens >= s.contextLength - 8;
  if (!s.ledger) return;
  const m = s.ledger.metrics;
  m.writtenTokens = (m.writtenTokens ?? 0) + tokens;
  m.writingMs = (m.writingMs ?? 0) + Math.round(ms);
}

/** An answer of the model with this many tool calls. */
export function answerCalled(sessionId: string, calls: number) {
  const m = sessions.get(sessionId)?.ledger?.metrics;
  if (!m || calls === 0) return;
  m.answers = (m.answers ?? 0) + 1;
  m.callsAsked = (m.callsAsked ?? 0) + calls;
  m.mostCalls = Math.max(m.mostCalls ?? 0, calls);
  if (calls > 1) m.answersWithSeveral = (m.answersWithSeveral ?? 0) + 1;
}

/** Tokens a request of this session can have, as decided for the last one. */
export const contextOf = (sessionId: string): number | undefined =>
  sessions.get(sessionId)?.contextLength;

/** Configured, on the server, used; the difference is what people look for when something is cut. */
function contextLine(says: ServerSupport, used: number, reserve: number) {
  const { context, configured, textFactor } = says;
  if (!context)
    return `Context: ${used} tokens, as configured; the server did not say what it has. ${reserve} kept free for the answer`;
  const where =
    context.from === "running"
      ? "on the server"
      : "as the server will start it";
  const advice =
    configured && configured > context.tokens
      ? "; config.yaml has more than there is, the smaller number is used"
      : configured && configured < context.tokens * 0.9
        ? "; config.yaml leaves the rest unused"
        : "";
  const flags = Object.entries(context.flags ?? {})
    .filter(([k]) => k !== "ctx-size" && k !== "parallel")
    .map(([k, v]) => `${k} ${v}`);
  return [
    `Context: ${used} tokens used of ${context.tokens} ${where}${context.slots ? ` (${context.slots} slot${context.slots > 1 ? "s" : ""})` : ""}, ${configured ?? "nothing"} in config.yaml${advice}. ${reserve} kept free for the answer`,
    `Token counts: estimated${textFactor ? `, corrected by the server's tokenizer (×${textFactor})` : ""} and by what it reports${context.build ? `. Server ${context.build}` : ""}${flags.length > 0 ? `, ${flags.join(", ")}` : ""}`,
  ].join("\n");
}

/** What the server does with the requests of this session, for the report. */
const servers = new Map<string, ServerSupport>();
export const serverSays = (sessionId: string, support: ServerSupport) =>
  servers.set(sessionId, support);

export interface StartBudget {
  request: string;
  budget: number;
  perFile: number;
  /** For a task of a list: the lines it names, and whether the plan is new. */
  lines?: Map<string, number>;
  withTests?: boolean;
  newPlan?: boolean;
}

/** A task of a list begins with the places it names and their tests, and with nothing of the others. */
function itemStart(s: Session, t: TaskLedger): StartBudget | undefined {
  const p = currentPart(t);
  if (!p || p.looked) return undefined;
  p.looked = true;
  const read = s.budget.on("start") && own(t.ops, p).length === 0;
  return {
    request: read ? (p.text ?? p.title) : "",
    budget: Math.min(8_000, Math.round(s.contextLength / 10)),
    perFile: s.budget.wholeFile,
    lines: new Map(
      (p.files ?? []).flatMap((f) =>
        f.line ? [[f.path, f.line] as [string, number]] : [],
      ),
    ),
    withTests: true,
    newPlan: t.metrics.requests === 0 && t.ops.length === 0,
  };
}
/** A task of the list has just begun, and the extension has not read what it names yet. */
export function itemBegins(sessionId: string): boolean {
  const t = sessions.get(sessionId)?.ledger;
  const p = t && currentPart(t);
  return !!p && itemized(t) && !p.looked;
}
export const hasItems = (sessionId: string): boolean => {
  const t = sessions.get(sessionId)?.ledger;
  return !!t && itemized(t);
};
/** Tests of the task under way may be run: its verification is part of what was asked for. */
export function mayTest(
  sessionId: string,
  kind: "tests" | "find-tests",
  files: string[],
): boolean {
  const t = sessions.get(sessionId)?.ledger;
  return (
    !!t &&
    itemized(t) &&
    !testsUnwanted(t) &&
    (kind === "find-tests" || files.length > 0)
  );
}

/** Room for a first look: at most an eighth of the context, and only before anything was done. */
export function startBudget(sessionId: string): StartBudget | undefined {
  const s = sessions.get(sessionId);
  const t = s?.ledger;
  if (s && t && itemized(t)) return itemStart(s, t);
  if (
    !s ||
    !t ||
    !s.budget.on("start") ||
    s.takenOver ||
    s.choice?.length ||
    !t.implementation ||
    t.metrics.start ||
    t.ops.length > 0 ||
    t.changes.length > 0
  )
    return undefined;
  return {
    request: t.request,
    budget: Math.min(10_000, Math.round(s.contextLength / 8)),
    perFile: s.budget.wholeFile,
  };
}

/** The extension makes the first calls itself; which results they bring is noted with the next request. */
export function firstCalls(
  sessionId: string,
  callIds: string[],
  considered: number,
) {
  const s = sessions.get(sessionId);
  if (s) s.first = { callIds, considered, at: Date.now() };
}

function noteFirstCalls(s: Session) {
  if (!s.first || !s.ledger) return;
  const { callIds, considered, at } = s.first;
  s.first = undefined;
  s.ledger.metrics.start = {
    refs: [...s.holders]
      .filter(([, ids]) => callIds.some((id) => ids.has(id)))
      .map(([ref]) => ref),
    considered,
    ms: Date.now() - at,
  };
}

/**
 * How much the model may think in this step, where the user has set a limit for collecting: after
 * reads that all went well, before there is enough to start. Everything else is thought through:
 * the first step, planning, the change itself, a failure, the tests.
 */
export function thinkingLimit(
  sessionId: string,
  history: ChatHistoryItem[],
): number | undefined {
  const s = sessions.get(sessionId);
  if (s?.budget.readingThought === undefined || !s.ledger || s.loop)
    return undefined;
  if (stageOf(s.ledger) !== "inspect") return undefined;
  const last = history.findLast((h) => h.toolCallStates?.length);
  if (!last || history.indexOf(last) < lastUserIndex(history)) return undefined;
  return last.toolCallStates!.every(
    (c) => c.status === "done" && effectOf(c) === "read",
  )
    ? s.budget.readingThought
    : undefined;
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
  const s = sessions.get(sessionId);
  const t = s?.ledger;
  if (!s || !t) return;
  t.metrics[kind] += n;
  if (kind === "compactions")
    s.compactions = [
      ...s.compactions.slice(-5),
      { request: t.metrics.requests, done: achieved(t) },
    ];
}

/** What shortening an old result needs to know about it (see redux/util/condense.ts). */
export function condenseHelp(
  sessionId: string,
  history: ChatHistoryItem[] = [],
): CondenseHelp {
  const s = sessionFor(sessionId);
  const inUse = namesInUse(history);
  const refOf = (callId: string) =>
    [...s.holders].find(([, ids]) => ids.has(callId))?.[0];
  return {
    byId: !!s.ledger,
    refOf,
    info(callId, tool, args, output) {
      const ref = refOf(callId);
      const op = s.ledger?.ops.find((o) => o.ref === ref);
      const review =
        s.ledger && s.budget.on("reviews") && args?.filepath
          ? reviewOf(s.ledger, normalizePathArg(String(args.filepath)))
          : undefined;
      return {
        ref: ref && s.registry.byRef(ref) ? ref : undefined,
        version: /\bversion ([0-9a-f]{6,8})\b/.exec(output)?.[1],
        review: review?.id,
        summary:
          op?.summary ??
          (ref && s.registry.byRef(ref)?.summary) ??
          summarizeResult(tool, args, [
            { name: "", description: "", content: output },
          ]),
      };
    },
    excerpt: (text, max) => relevantLines(s, text, max),
    focus: (text, max) => (s.targets ? focus(text, s.targets, inUse, max) : ""),
    needed: (callId, tool, args) => {
      if (!s.budget.on("masking")) return false;
      const ref = refOf(callId);
      const kept = !!ref && !!s.registry.byRef(ref);
      // a command or a tool of the user is not run a second time just to see its result again
      const again = !!scopeOf(tool, args) || BOOKKEEPING.has(tool);
      return stillNeeded(s, callId) || (!kept && !again);
    },
  };
}

const NAMES_IN_USE = { steps: 8, names: 40 };
/** Names in the code that the model wrote, thought or asked about in its last steps. */
export function namesInUse(history: ChatHistoryItem[]): string[] {
  const names = new Set<string>();
  const steps = history
    .filter((h) => h.message.role !== "user" && h.message.role !== "tool")
    .slice(-2 * NAMES_IN_USE.steps)
    .reverse();
  for (const h of steps) {
    const said = [
      renderChatMessage(h.message),
      h.reasoning?.text ?? "",
      ...(h.toolCallStates ?? []).map((c) => JSON.stringify(c.parsedArgs)),
    ].join("\n");
    for (const name of codeNames(said)) names.add(name);
    if (names.size >= NAMES_IN_USE.names) break;
  }
  return [...names].slice(0, NAMES_IN_USE.names);
}

/** The last thing that went wrong, until something was run or changed after it. */
function stillNeeded(s: Session, callId: string): boolean {
  const t = s.ledger;
  if (!t) return false;
  const v = t.verifications.at(-1);
  if (v && !v.passed && v.op === callId) return true;
  const last = t.ops.at(-1);
  return last?.status === "failed" && last.key === s.trace.at(-1)?.key
    ? s.trace.at(-1)?.callId === callId
    : false;
}

const CARRIED_CHARS = 3000;
/**
 * Of the room for the conversation: source, and what else was found. What a small context gets back by
 * a record has to be enough for some more steps, or there is one with every step.
 */
const carriedShare = (room: number) => Math.min(0.55, 0.35 + room / 250_000);
const LISTED = { share: 0.08, chars: 6000 };

/**
 * What a summary of the older conversation has to carry besides the summariser's words: the user's
 * request as it was, and what was found, by id and with the lines that matter.
 */
const sameFile = (a: string, b: string) =>
  a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);

export function carriedEvidence(
  sessionId: string,
  history: ChatHistoryItem[] = [],
  /** The last item that goes: what comes after it stays in the conversation as it is. */
  endIdx = history.length - 1,
): {
  request?: string;
  evidence: string;
  /** What of it is there in full, for `carriedBy`. */
  files: FileInRecord[];
  whole: string[];
} {
  const s = sessions.get(sessionId);
  if (!s) return { evidence: "", files: [], whole: [] };
  const parts: string[] = [];
  const wide = s.budget.on("compaction");
  const forAll = s.room ?? s.contextLength * 0.6;
  const room = carriedShare(forAll) * forAll;
  // for everything that is not source
  let left = wide
    ? Math.min(LISTED.chars, LISTED.share * forAll * 3.2)
    : CARRIED_CHARS;
  const t = s.ledger;
  const mine = t && itemized(t) ? partView(t) : undefined;
  const named = (mine && currentPart(t!)?.files) ?? [];
  const all = s.registry
    .list()
    .reverse()
    // what was read for a task that has ended can be had back, and is not carried along
    .filter(
      (e) =>
        !mine ||
        mine.ops.some((o) => o.ref === e.ref) ||
        (!!e.args?.filepath &&
          named.some((f) =>
            sameFile(f.path, normalizePathArg(String(e.args.filepath))),
          )),
    );
  const stays = new Set(
    history
      .slice(endIdx + 1)
      .flatMap((h) =>
        (h.toolCallStates ?? []).map((c) => c.toolCall.id ?? c.toolCallId),
      ),
  );
  const there = (ref: string) =>
    [...(s.holders.get(ref) ?? [])].some((id) => stays.has(id));
  const reads = all.filter((e) => /^read_/.test(e.tool) && !there(e.ref));
  // what was read says more than how it was found
  const files = wide ? filesRead(s, reads, namesInUse(history), room) : [];
  parts.push(...files.map((f) => f.text));
  const whole = files.flatMap((f) => f.whole);
  const told = new Set(files.flatMap((f) => f.refs));
  for (const e of [...reads, ...all.filter((x) => !reads.includes(x))]) {
    if (told.has(e.ref) || there(e.ref)) continue;
    // of searches and lists it is enough to know that they were made and what came of it
    const listed =
      wide && !/^(read_|git_show|git_diff|run_|find_|get_)/.test(e.tool);
    // the change the task may be about
    const all =
      wide && /^git_(show|diff)$/.test(e.tool)
        ? renderContextItems(e.items)
        : "";
    const full = !!all && all.length <= Math.min(5000, left - 200);
    if (full) whole.push(e.ref);
    const lines = listed
      ? ""
      : full
        ? all
        : relevant(s, e.items, wide ? 900 : 700);
    const text = `${e.ref} ${e.tool}: ${e.summary}${lines ? `\n${lines}` : ""}`;
    if (text.length > left) continue;
    left -= text.length;
    parts.push(text);
  }
  return {
    files,
    whole,
    request: s.ledger?.request,
    evidence: parts.length
      ? `EVIDENCE COLLECTED SO FAR (current; get_task_state evidence="E…" returns one in full):\n${parts.join("\n\n")}`
      : "",
  };
}

interface FileInRecord {
  /** Results of which every line is in the record. */
  whole: string[];
  refs: string[];
  path: string;
  lines: number[];
  text: string;
}

const rangesOf = (numbers: number[]): string => {
  const out: [number, number][] = [];
  for (const n of numbers) {
    const last = out.at(-1);
    if (last && n === last[1] + 1) last[1] = n;
    else out.push([n, n]);
  }
  return out.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(", ");
};

/**
 * What was read, once and by file, however many calls it came with. As long as it fits it is there
 * line by line: what a change needs of a file cannot be told from the words of the request. If it does
 * not fit, the longest files give way first; of those stay the blocks that were asked for, the parts
 * the task and the model work with, and what was read last. Files are in the order they were read in,
 * so that the next record begins like this one and the server has processed that already.
 */
function filesRead(
  s: Session,
  reads: { ref: string; args: any; items: ContextItem[] }[],
  inUse: string[],
  /** Tokens. */
  room: number,
): FileInRecord[] {
  interface Seen {
    calls: { ref: string; lines: number[]; part: boolean }[];
    lines: Map<number, string>;
  }
  const byFile = new Map<string, Seen>();
  // the first call first
  for (const e of [...reads].reverse()) {
    const file = e.args?.filepath && normalizePathArg(String(e.args.filepath));
    const lines = [
      ...renderContextItems(e.items).matchAll(/^\s*(\d+)\| ?.*$/gm),
    ];
    if (!file || lines.length === 0) continue;
    const seen: Seen = byFile.get(file) ?? { calls: [], lines: new Map() };
    seen.calls.push({
      ref: e.ref,
      lines: lines.map((m) => Number(m[1])),
      // a block or a few lines that were asked for, not a file to see what is in it
      part:
        lines.length <= BLOCK_LINES && !!(e.args.startLine ?? e.args.symbol),
    });
    for (const m of lines) seen.lines.set(Number(m[1]), m[0]);
    byFile.set(file, seen);
  }
  const tokens = (text: string) => estimateTokens(text, tokenFactor());
  const render = (seen: Seen, numbers: number[]) =>
    numbers
      .flatMap((n, i) =>
        i > 0 && n > numbers[i - 1] + 1
          ? ["  …", seen.lines.get(n)!]
          : [seen.lines.get(n)!],
      )
      .join("\n");
  const files = [...byFile].map(([path, seen]) => {
    const numbers = [...seen.lines.keys()].sort((x, y) => x - y);
    const text = render(seen, numbers);
    return { path, seen, numbers, text, size: tokens(text) + 40 };
  });
  // so much each may take that all of it fits
  let left = room;
  let cap = Infinity;
  const bySize = [...files].sort((x, y) => x.size - y.size);
  bySize.forEach((f, i) => {
    const share = left / (bySize.length - i);
    if (f.size > share) cap = Math.min(cap, share);
    left -= Math.min(f.size, share);
  });
  return files.map(({ path, seen, numbers, text, size }) => {
    let kept = numbers;
    if (size > cap) {
      const most = cap - 40;
      const keep = new Set<number>();
      let used = 0;
      const perLine = (n: number) => tokens(`${seen.lines.get(n)!}\n`);
      const add = (n: number) => {
        if (keep.has(n) || !seen.lines.has(n)) return true;
        const more = perLine(n);
        if (used + more > most) return false;
        keep.add(n);
        used += more;
        return true;
      };
      for (const n of s.asked.get(path) ?? []) add(n);
      for (const c of [...seen.calls].reverse())
        if (c.part) for (const n of c.lines) if (!add(n)) break;
      const chosen = s.targets
        ? focus(
            // a line that was not read ends a part
            numbers
              .flatMap((n, i) =>
                i > 0 && n > numbers[i - 1] + 1
                  ? ["", seen.lines.get(n)!]
                  : [seen.lines.get(n)!],
              )
              .join("\n"),
            s.targets,
            inUse,
            most * 0.6 * (text.length / size),
          )
        : "";
      for (const m of chosen.matchAll(/^\s*(\d+)\| /gm)) add(Number(m[1]));
      for (const c of [...seen.calls].reverse())
        for (const n of c.lines) if (!add(n)) break;
      kept = [...keep].sort((x, y) => x - y);
    }
    const there = new Set(kept);
    const refs = seen.calls.map((c) => c.ref);
    const gone = numbers.filter((n) => !there.has(n));
    return {
      refs,
      path,
      lines: kept,
      whole: seen.calls
        .filter((c) => c.lines.every((n) => there.has(n)))
        .map((c) => c.ref),
      text: `${refs[0]} ${path}${refs.length > 1 ? ` (also ${refs.slice(1).join(", ")})` : ""}, lines ${rangesOf(kept)}${gone.length ? ` (${rangesOf(gone)} were read too and left out here; read_file gives them back)` : ", all that was read"}:\n${render(seen, kept)}`,
    };
  });
}

/** Tokens the conversation can have in the requests of a session (see contextBudget). */
export function useRoom(sessionId: string, tokens: number) {
  sessionFor(sessionId).room = tokens;
}

const COMPACTED = {
  /** Requests within which compactions without progress are counted. */
  window: 8,
  /** So often it may happen in that window. */
  again: 2,
  /** Conclusions of the model that are taken along, and how much of each. */
  assistant: 4,
  chars: 700,
};

/** What the task has achieved: changes, runs, conclusions, finished steps, and what was new to it. */
const achieved = (t: TaskLedger) =>
  [
    t.changes.filter((c) => c.state === "applied").length,
    t.verifications.length,
    t.lastFinding,
    t.steps.filter((x) => x.state === "completed").length,
    // a long task fills the room more than once; what does not help is filling it with the same
    t.ops.filter((o) => o.novel).length,
  ].join("/");

/**
 * Whether the older conversation may be replaced once more. Doing that again and again within a
 * few requests without the task getting any further does not help: then only the last round is kept
 * (a fresh start from the recorded state), and if that does not help either, the turn ends.
 */
export const partsDone = (sessionId: string): number =>
  sessions
    .get(sessionId)
    ?.ledger?.parts?.filter((p) => p.state !== "open" && p.state !== "active")
    .length ?? 0;

/**
 * A part of the task has ended since the last request, and what is needed of it is on the disk: the
 * next one can begin without the conversation of this one. Whether it does is decided by how much
 * of the context is taken.
 */
export async function takeFreshStart(
  sessionId: string,
): Promise<"part" | "task" | undefined> {
  const s = sessions.get(sessionId);
  if (!s?.partEnded || !s.budget.on("compaction")) return undefined;
  s.partEnded = false;
  await flushTasks();
  return s.ledger && itemized(s.ledger) ? "task" : "part";
}

export function compactionPlan(
  sessionId: string,
): "usual" | "handoff" | "stop" {
  const s = sessions.get(sessionId);
  const t = s?.ledger;
  if (!s || !t || !s.budget.on("watchdog")) return "usual";
  const now = { request: t.metrics.requests, done: achieved(t) };
  const same = s.compactions.filter(
    (c) => now.request - c.request <= COMPACTED.window && c.done === now.done,
  );
  // one request can take two of them
  const times = new Set(same.map((c) => c.request)).size;
  if (times < COMPACTED.again) return "usual";
  if (times === COMPACTED.again) {
    addEvent(
      t,
      "compaction",
      "the conversation filled up again and again without progress: continued from the recorded state",
      Date.now(),
    );
    return "handoff";
  }
  if (stepsAside(s)) return "handoff";
  s.stuck = true;
  addEvent(
    t,
    "compaction",
    "the conversation keeps filling up without progress: the turn ends with what is known",
    Date.now(),
  );
  return "stop";
}

/**
 * What takes the place of the older conversation: the user's words as they were, what was collected
 * with the ids it can be had back by, and what the assistant concluded. It is put together by the
 * extension, no model summarises anything. The state of the task is not in here: that is at the end
 * of every request, and there is only one. Returns undefined where there is no task to go by.
 */
export function recordedConversation(
  sessionId: string,
  history: ChatHistoryItem[],
  endIdx: number,
): { text: string; problem?: string; use(): void } | undefined {
  const s = sessions.get(sessionId);
  const t = s?.ledger;
  if (!s || !t) return undefined;
  const gone = history.slice(0, endIdx + 1);
  const said = gone
    .filter((h) => h.message.role === "user")
    .map((h) => sentText(s, h).trim())
    .filter(Boolean);
  // of a task that has ended only its record counts, not what was thought about it
  const list = itemized(t);
  const from = list ? (s.part?.from ?? 0) : 0;
  const request =
    s.takenOver || said.length === 0
      ? list
        ? withoutItems(t, t.request)
        : t.request
      : said[0];
  const later = said.slice(1).slice(-4);
  // what it said, or else thought: the end, where the conclusions are. Without them it draws them anew.
  const concluded = gone
    .slice(from)
    .filter(
      (h) => h.message.role === "assistant" || h.message.role === "thinking",
    )
    .map((h) =>
      [
        renderChatMessage(h.message).trim(),
        h.reasoning?.text?.trim() ?? "",
      ].find((x) => x.length > 80),
    )
    .filter((x) => x !== undefined)
    .slice(-COMPACTED.assistant)
    .map((x) => x.replace(/\s+/g, " "))
    .map((x) =>
      x.length > COMPACTED.chars ? `…${x.slice(-COMPACTED.chars)}` : x,
    );
  const kept = notRunAgain(sessionId, gone.slice(from));
  const { evidence, files, whole } = carriedEvidence(
    sessionId,
    history,
    endIdx,
  );
  const id = `record-${history.length}-${endIdx}`;
  const text = [
    `${RECORD_START} The current state of the task (plan, changes, findings, next step) is at the end of this request. [${id}]`,
    `REQUEST THIS TASK STARTED WITH (verbatim):\n${request.slice(0, 6000)}`,
    ...(later.length > 0
      ? [
          `WHAT THE USER SAID SINCE (verbatim):\n${later.map((x) => x.slice(0, 2000)).join("\n---\n")}`,
        ]
      : []),
    ...(evidence ? [evidence] : []),
    ...(kept.length > 0
      ? [`RESULTS THAT ARE NOT RUN AGAIN:\n${kept.join("\n\n")}`]
      : []),
    ...(concluded.length > 0
      ? [
          `WHAT THE ASSISTANT WROTE (not checked):\n${concluded.map((x) => `- ${x}`).join("\n")}`,
        ]
      : []),
  ].join("\n\n");
  return {
    text,
    problem: recordProblem(s, t, text, later),
    use() {
      for (const ids of s.holders.values())
        for (const x of ids) if (isRecord(x)) ids.delete(x);
      s.recordId = id;
      for (const f of files) s.registry.carriedBy(id, f.whole, f.path, f.lines);
      s.registry.carriedBy(id, whole);
      for (const ref of whole)
        s.holders.set(ref, (s.holders.get(ref) ?? new Set()).add(id));
    },
  };
}

const EDITS =
  /^(edit_|multi_edit|single_find|create_new_file|apply_patch|replace_lines|insert_lines|rename_symbol)/;
const NOT_AGAIN = { results: 6, chars: 2500 };
/**
 * What commands and tools of the user returned, and the last failure: it would take running them once
 * more to see that again, and they may have done something.
 */
function notRunAgain(sessionId: string, gone: ChatHistoryItem[]): string[] {
  const s = sessionFor(sessionId);
  const help = condenseHelp(sessionId);
  return gone
    .flatMap((h) => h.toolCallStates ?? [])
    .filter((c) => {
      const tool = c.toolCall.function?.name ?? "";
      return (
        !!c.output?.length &&
        !BOOKKEEPING.has(tool) &&
        !EDITS.test(tool) &&
        help.needed!(c.toolCall.id ?? c.toolCallId, tool, c.parsedArgs)
      );
    })
    .slice(-NOT_AGAIN.results)
    .map((c) => {
      const text = stripAnsi(renderContextItems(c.output!)).trim();
      const args = JSON.stringify(c.parsedArgs ?? {}).slice(0, 160);
      return `${c.toolCall.function?.name} ${args}:\n${text.length > NOT_AGAIN.chars ? relevantLines(s, text, NOT_AGAIN.chars) || text.slice(-NOT_AGAIN.chars) : text}`;
    });
}

/** Why a record must not take the place of the conversation. */
function recordProblem(
  s: Session,
  t: TaskLedger,
  text: string,
  later: string[],
): string | undefined {
  const brief = renderBrief(t, true, {
    limit: s.budget.state * 1.5,
    factor: tokenFactor(),
  });
  if (
    !text.includes(t.request.slice(0, 200).trim()) &&
    !s.takenOver &&
    !itemized(t)
  )
    if (!text.includes(t.request.slice(0, 60).trim()))
      return "the request is missing";
  if (later.some((x) => !text.includes(x.slice(0, 60))))
    return "something the user said is missing";
  if (!/^Next: \S/m.test(brief)) return "the next step is missing";
  if (t.criteria.some((c) => !brief.includes(c.text)))
    return "criteria are missing";
  const files = [
    ...new Set(
      // of a list, those of the task under way
      (itemized(t) ? (currentPart(t) ? partView(t).changes : []) : t.changes)
        .filter((c) => c.state === "applied")
        .flatMap((c) => c.files),
    ),
  ];
  if (files.length > 0 && !files.slice(0, 12).every((f) => brief.includes(f)))
    return "changed files are missing";
  const refs = new Set(text.match(/^E\d+(?= )/gm) ?? []);
  for (const r of refs)
    if (!s.registry.byRef(r)) return `${r} cannot be had back`;
  if (/<\/?(tool_call|function=|tool_response)/.test(text))
    return "it contains the markup of tool calls";
  if (
    estimateTokens(text + brief, tokenFactor()) >
    s.budget.compact * s.contextLength * 0.6
  )
    return "it is too long";
  return undefined;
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
  const says = servers.get(sessionId);
  return [
    renderTaskReport(s.ledger),
    ...(says
      ? [
          `Several tool calls per answer: ${says.severalCalls.on ? "asked for" : "not asked for"} (${{ config: "set in config.yaml", template: "as the model's template on the server says", "no answer": "the server did not say whether the model can", "not a local server": "not a local server" }[says.severalCalls.from]})`,
          `Thinking while collecting: ${s.budget.readingThought === undefined ? "no limit set" : says.thinkingBudget ? `at most ${s.budget.readingThought} tokens` : "limit set, but this server does not take one, or config.yaml sets its own"}`,
          contextLine(says, s.contextLength, s.budget.reserve),
        ]
      : []),
    ...(offered.get(sessionId)?.left.length
      ? [
          `Tools left out, for the list would take more than a third of this context: ${offered.get(sessionId)!.left.join(", ")}`,
        ]
      : []),
    ...(s.onDisk.size > 0
      ? [
          `Results on the disk for after a restart: ${[...s.onDisk].slice(-20).join(" ")}`,
        ]
      : []),
    "",
    "Last requests (results in full / shortened / missing)",
    ...list.map(
      (r, i) =>
        `- ${i - list.length + 1}: ${r.tokens} tokens (${Math.round(r.share * 100)}%), ${r.full.join(" ") || "-"} / ${r.short.join(" ") || "-"} / ${r.missing.join(" ") || "-"}${r.reasoning ? `, reasoning of ${r.reasoning} steps` : ""}${r.parts ? `; about ${r.parts.system} system, ${r.parts.tools} tools, ${r.parts.results} results, ${r.parts.state} state${r.stateApart ? " in its own message" : ""} (version ${r.state ?? "-"})` : ""}${r.served ? `; server: ${r.served.tokens} tokens${r.served.cached !== undefined ? `, ${r.served.cached} of them cached` : ""}, first token after ${r.served.firstTokenMs} ms${r.served.written ? `, wrote ${r.served.written.tokens} at ${speed(r.served.written.tokens, r.served.written.ms)}` : ""}${r.served.full ? ", CUT OFF: the context was full" : ""}` : ""}${r.trimmed ? ", trimmed" : ""}${r.hasUserRequest ? "" : ", WITHOUT the request"}${r.unpaired.length ? `, unpaired: ${r.unpaired.length}` : ""}`,
    ),
  ].join("\n");
}

// In the developer tools of the webview: __continueTask.report(), __continueTask.requests()
(globalThis as any).__continueTask = {
  report: () => taskReport([...sessions.keys()].at(-1) ?? ""),
  requests: () => requestShapes([...sessions.keys()].at(-1) ?? ""),
};

/** A message of the user as it is sent: the text of the listed tasks comes one at a time, at the end. */
function sentText(s: Session, h: ChatHistoryItem): string {
  const text = userMessageText(h);
  const t = s.ledger;
  if (!t || !itemized(t)) return text;
  const id = (h.message as { id?: string }).id ?? text.slice(0, 200);
  let sent = s.asSent.get(id);
  // decided once: the beginning of the requests must not change
  if (sent === undefined) s.asSent.set(id, (sent = withoutItems(t, text)));
  return sent;
}
export function historyAsSent(
  sessionId: string,
  history: ChatHistoryItem[],
): ChatHistoryItem[] {
  const s = sessions.get(sessionId);
  if (!s?.ledger || !itemized(s.ledger)) return history;
  return history.map((h) => {
    if (h.message.role !== "user") return h;
    const sent = sentText(s, h);
    if (sent === userMessageText(h)) return h;
    const { content } = h.message;
    return {
      ...h,
      message: {
        ...h.message,
        content: Array.isArray(content)
          ? [
              { type: "text" as const, text: sent },
              ...content.filter((x) => x.type !== "text"),
            ]
          : sent,
      },
    };
  });
}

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
  if (s.part) s.part.from ??= history.length;
  const { hidden, present } = whereRefsAre(s, history, replaced);
  // after a single lookup its result, which is right above, says it all
  if (
    !s.takenOver &&
    !s.loop &&
    !s.editNote &&
    !t.parts &&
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
  const parts = [
    renderBrief(t, elsewhere, {
      hidden,
      present,
      reviews: s.budget.on("reviews"),
      // a loop or a summing-up needs the list itself
      short: s.budget.on("short") && !s.loop,
      ...(s.budget.on("state")
        ? {
            // the first request after a break may take more, once
            limit: s.budget.state * (elsewhere ? 1.5 : 1),
            factor: tokenFactor(),
          }
        : {}),
    }),
  ];
  if (s.editNote) parts.push(s.editNote);
  if (
    t.metrics.unique > 0 &&
    t.metrics.unique % RECORD_NOTE_FROM_OPS === 0 &&
    !t.findings.some((f) => f.kind !== "convention")
  )
    parts.push(
      "If you found the cause or ruled an explanation out, record it with save_task_state (findings, hypotheses): only what is recorded survives this conversation.",
    );
  const idle = idleTail(s.trace);
  if (s.budget.on("watchdog") && idle.length >= s.budget.watchdog) {
    parts.push(synthesis(t, idle));
  } else if (s.loop) {
    parts.push(
      `You are going in circles (${s.loop.length} calls without anything new): ${s.loop.ops
        .slice(-4)
        .map((o) => o.summary)
        .join(
          "; ",
        )}. These will not be run again. Do something else now: ${nextStep(t)} If that is not possible, name the one thing that stops you (update_plan with ${itemized(t) ? 'item status "blocked"' : "a blocked step"}, or ask_user).`,
    );
  } else {
    const n = stepsSinceReady(s, t);
    if (n >= READY.decide)
      parts.push(
        `${n} steps since there was enough to start, and nothing is written yet. ${DECIDE}${n >= READY.firm ? " Your next call has to be the change itself or ask_user." : ""}`,
      );
    else if (n >= READY.note)
      parts.push(
        "Read what the change itself still needs, several files in one step if you can, then make it.",
      );
  }
  return parts.join("\n");
}

/**
 * After a run of calls that brought nothing: the next answer has to begin with what is known. The
 * parts of it that the extension can tell are given, so that the model decides and does not search.
 */
function synthesis(t: TaskLedger, idle: OpTrace[]): string {
  const p = itemized(t) ? currentPart(t) : undefined;
  const open = p ? [`${p.id} ${p.title}`] : completion(t).open;
  const unknown = t.findings.filter((f) => f.kind === "unknown");
  const files = p
    ? [
        ...new Set(
          partView(t, p)
            .ops.filter((o) => o.status === "ok" && /^read_/.test(o.tool))
            .map((o) => o.target),
        ),
      ].slice(-6)
    : t.reviews.slice(-6).map((r) => r.path);
  return [
    `STOP AND SUM UP: the last ${idle.length} calls brought nothing new (${[...new Set(idle.slice(-4).map((o) => o.summary))].join("; ")}). They will not be run again. Before your next call, write in at most five lines:`,
    `1. What is known. On record: ${files.length ? `${files.join(", ")} were read` : "no file was read yet"}${t.lastFinding ? `, ${t.lastFinding} findings` : ", no findings were written down"}.`,
    `2. What is still to be met: ${open.slice(0, 4).join("; ") || "nothing"}.`,
    `3. The one question that is open${unknown.length ? ` (on record: ${unknown[0].text})` : ""}, or "none".`,
    `4. The action that brings the task forward. Suggested: ${nextStep(t)}`,
    p
      ? `Then take that action. If it is not possible: update_plan item={"id":"${p.id}","status":"blocked","note":"what stops it","needs":"what would solve it"}, and the next task begins.`
      : "Then take that action. If it is not possible, say what stops you with ask_user or a blocked step of the plan.",
  ].join("\n");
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

/** Whether an answer ends with something that is still to be done, or with a question. */
export function endOfAnnouncement(answer: string): boolean {
  const last = sentencesOf(answer).at(-1) ?? "";
  return (
    /\?\s*$/.test(last) || (ANNOUNCES.test(last) && !NO_ANNOUNCEMENT.test(last))
  );
}
const sentencesOf = (answer: string) =>
  answer
    .replace(/```[\s\S]*?```/g, " ")
    .split(/(?<=[.!?:])\s+|\n+/)
    .map((x) => x.trim())
    .filter(Boolean);

/**
 * A turn that ended without a tool call although it only announces one, or that reports a test
 * result nobody produced. Returns the note for one more attempt.
 */
export function endOfTurnProblem(
  sessionId: string,
  answer: string,
): string | undefined {
  const t = sessions.get(sessionId)?.ledger;
  const sentences = sentencesOf(answer);
  const last = sentences.at(-1) ?? "";
  if (ANNOUNCES.test(last) && !NO_ANNOUNCEMENT.test(last)) {
    return `\n\nYou announced "${last.slice(0, 140)}" and stopped without doing it. Call the tool for it now, or give the final answer.${t ? ` ${nextStep(t)}` : ""}`;
  }
  if (t && itemized(t)) return endOfItems(t, answer, last);
  const part = t?.implementation && !t.blocker ? openParts(t)[0] : undefined;
  if (t && part && !/\?\s*$/.test(last))
    return `\n\nThe task is not finished: ${part} is left. ${nextStep(t)} If something keeps you from it, mark the step blocked and say what is needed.`;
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

const CLAIMS_ALL =
  /\b(?:all|every|both|each)\b[^.\n]{0,40}\b(?:tasks?|findings?|issues?|bugs?|items?|points?|of them)\b[^.\n]{0,40}\b(?:fixed|done|complete[d]?|resolved|addressed|implemented|finished)\b/i;

/** The answer ended while there is a list: whether something can still be done, and what the report leaves out. */
function endOfItems(
  t: TaskLedger,
  answer: string,
  last: string,
): string | undefined {
  const p = currentPart(t);
  if (p)
    return /\?\s*$/.test(last)
      ? `\n\nA question about ${p.id} goes through ask_user; the other tasks go on meanwhile. ${nextStep(t)}`
      : `\n\nThe list is not finished: ${p.id} is under way. ${nextStep(t)}`;
  if (
    !t.finalRun &&
    !testsUnwanted(t) &&
    !t.parts!.some((x) => x.noRun) &&
    lastRunDue(t).length > 0
  ) {
    t.finalRun = true;
    return `\n\n${nextStep({ ...t, finalRun: undefined })}`;
  }
  const open = unresolved(t);
  const missing = open.filter((x) => !mentions(answer, x.id));
  const names = (list: typeof open) =>
    list.map((x) => `${x.id} (${standingOf(t, x)})`).join(", ");
  if (open.length > 0 && CLAIMS_ALL.test(answer))
    return `\n\nNot all is done: ${names(open)}. Write the report again by the groups under Next, with every task.`;
  if (missing.length > 0)
    return `\n\nThe report leaves out ${names(missing)}. Write it again by the groups under Next, with every task.`;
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

const NOT_TO_RUN =
  /\b(?:do not|don't|dont|without|no need to|never)\s+(?:run|execut)\w*/i;
const ABOUT_A_RUN =
  /\b(?:re)?(?:run|execut)\w*\b[^.\n]*\b(?:tests?|specs?|suite)\b|\b(?:tests?|specs?|suite)\b[^.\n]*\b(?:run|execut)\w*/i;

/**
 * A test was written and nobody has decided about running it. Calling the tool is how the user is
 * asked, so waiting for permission, or ending the turn, is not the next step. Undefined once it
 * ran, was tried, or the user was asked, whatever they answered.
 */
export function testRunDue(
  sessionId: string,
  history: ChatHistoryItem[],
  can: { runTests?: "asks" | "runs"; askUser: boolean },
): string | undefined {
  const t = sessions.get(sessionId)?.ledger;
  // with a list each task is asked for its own tests
  if (
    !t ||
    itemized(t) ||
    !(isTestTask(t.request) || isTestTask(t.deliverable))
  )
    return undefined;
  const request = history[lastUserIndex(history)];
  if (
    NOT_TO_RUN.test(t.request) ||
    (request && NOT_TO_RUN.test(userMessageText(request)))
  )
    return undefined;
  const specs = changedTestFiles(sessionId).filter(isSpec).slice(0, 5);
  if (
    specs.length === 0 ||
    currentVerifications(t).some((v) => v.kind === "tests")
  )
    return undefined;
  const calls = history
    .slice(lastUserIndex(history) + 1)
    .flatMap((h) => h.toolCallStates ?? []);
  const lastEdit = calls.findLastIndex((c) =>
    t.changes.some((x) => x.op === c.toolCallId && x.state === "applied"),
  );
  const decided = calls.some((c, i) => {
    const name = c.toolCall.function?.name;
    const isRun =
      (name === T.RunTests && !c.parsedArgs?.logId) ||
      (name === T.RunTerminalCommand &&
        verificationOf(String(c.parsedArgs?.command ?? ""), "")?.kind ===
          "tests");
    // a no counts for the whole request, a run only for what it has seen
    if (isRun) return c.status === "canceled" || i > lastEdit;
    return name === T.AskUser && i > lastEdit;
  });
  if (decided) return undefined;
  const files = JSON.stringify(specs);
  const start = `The test is written and was not run, and the user was not asked about it.`;
  if (can.runTests === "asks")
    return `${start} Call run_tests files=${files} now. That is how the user is asked: they see the call with Accept and Reject, and nothing runs before they accept. So it does not break a rule against running tests unasked. If they reject it, report that the test was not run.`;
  if (can.runTests === "runs")
    return `${start} Call run_tests files=${files} now: the user allowed this tool to run without being asked each time.`;
  return can.askUser
    ? `${start} Ask them now with ask_user whether to run ${files}, and do what they answer.`
    : undefined;
}

/** `update_plan` that marks the run of the test as blocked, although nobody was asked; once per request. */
export function blockedWithoutAsking(
  sessionId: string,
  history: ChatHistoryItem[],
  args: any,
  can: Parameters<typeof testRunDue>[2],
): string | undefined {
  const s = sessions.get(sessionId);
  if (!s?.ledger || s.toldToAsk === s.messageId) return undefined;
  const steps = s.ledger.steps;
  const waits = [
    ...(Array.isArray(args?.set) ? args.set : []),
    ...(Array.isArray(args?.steps) ? args.steps : []),
  ].some(
    (x) =>
      x?.status === "blocked" &&
      ABOUT_A_RUN.test(
        `${x.text ?? steps[Number(x.step) - 1]?.text ?? ""} ${x.note ?? ""}`,
      ),
  );
  const due = waits ? testRunDue(sessionId, history, can) : undefined;
  if (!due) return undefined;
  s.toldToAsk = s.messageId;
  return `Not marked blocked. ${due}`;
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
