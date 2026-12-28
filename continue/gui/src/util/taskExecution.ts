import {
  ChatHistoryItem,
  ContextItem,
  ContextItemWithId,
  ToolCallState,
} from "core";
import { CUSTOM_TOOL_GROUP, FILES_WRITTEN } from "core/tools/custom/types";
import { normalizeStatus } from "core/tools/memory/plan";
import { BuiltInToolNames as T } from "core/tools/builtIn";
import { renderContextItems } from "core/util/messageContent";
import {
  EvidenceRegistry,
  EvidenceVersion,
  normalizePathArg,
  operationKey,
  scopeOf,
  summarizeResult,
  versionKey,
} from "core/util/evidence";
import {
  detectLoop,
  FAILURE_LIMIT,
  failuresOf,
  LoopFinding,
  OpTrace,
} from "core/util/loopControl";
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
  investigationsSinceReady,
  isUnfinished,
  LedgerStatus,
  nextStep,
  recordChange,
  recordInspection,
  recordOp,
  recordRepeat,
  recordVerification,
  renderBrief,
  setLedgerStatus,
  setUnknowns,
  stepProblem,
  syncPlan,
  TaskLedger,
  TaskSummary,
  testConvention,
  verificationOf,
} from "core/util/taskLedger";
import type { InspectedChange } from "core/edit/journal/inspect";
import { inferRole } from "core/util/contextMap";
import { v4 as uuidv4 } from "uuid";

import { IIdeMessenger } from "../context/IdeMessenger";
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
  /** Conversation summaries seen so far. */
  summaries: number;
  inFlight: Map<string, Promise<void>>;
}

const MAX_SESSIONS = 5;
const MAX_TRACE = 40;
const SAVE_DELAY_MS = 500;
/** From how many recorded operations on the brief goes with a request. */
const BRIEF_FROM_OPS = 3;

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
      summaries: 0,
      inFlight: new Map(),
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
  s.planSeen = undefined;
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
  if (s.messageId === id) return;
  const now = Date.now();
  const text = userMessageText(history[i]);
  s.messageId = id;
  s.messageAt = now;
  s.wantsFresh = FRESH.test(text);
  s.loop = undefined;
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
          s.takenOver = true;
          s.resume = true;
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
        s.ledger = createLedger({
          id: uuidv4(),
          workspace,
          repo: repos.length === 1 ? repos[0] : undefined,
          sessionId,
          request: text,
          now,
        });
        s.takenOver = false;
      }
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

/** What the model can still see changes with a new request and when older messages are condensed. */
function epochOf(s: Session, history: ChatHistoryItem[]): string {
  const summaries = history.filter((h) => h.conversationSummary).length;
  if (summaries !== s.summaries) {
    s.summaries = summaries;
    s.registry.forgetNovelty();
    s.trace = [];
    s.loop = undefined;
  }
  return `${s.messageId ?? ""}|${summaries}`;
}

async function currentVersion(
  m: IIdeMessenger,
  tool: string,
  args: any,
): Promise<{ version?: string; watched: boolean }> {
  const scope = scopeOf(tool, args);
  if (!scope) return { watched: false };
  if (scope === "file") {
    const fp = await fileFingerprint(m.ide, args?.filepath);
    return { version: fp && versionKey(scope, NO_VERSION, fp), watched: true };
  }
  try {
    const res = await m.request("evidence/version", undefined);
    if (res.status !== "success" || !res.content) return { watched: false };
    return {
      version: versionKey(scope, res.content),
      watched: res.content.watched,
    };
  } catch {
    return { watched: false };
  }
}
/** Everything a call can depend on, to tell whether trying it again makes sense. */
async function worldOf(m: IIdeMessenger): Promise<string | undefined> {
  try {
    const res = await m.request("evidence/version", undefined);
    return res.status === "success" && res.content
      ? versionKey("git-tree", res.content)
      : undefined;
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
  version?: string;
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
  const texts = (v: unknown) =>
    (Array.isArray(v) ? v : v ? [v] : []).map((x) => String(x));
  for (const text of texts(args?.findings))
    addFinding(t, { kind: "fact", text }, now);
  for (const text of texts(args?.decisions))
    addFinding(t, { kind: "decision", text }, now);
  if (args?.unknowns !== undefined) setUnknowns(t, texts(args.unknowns), now);
  changed(s);
  return refusals.length ? refusals.join("\n") : undefined;
}

export async function beforeTool(
  m: IIdeMessenger,
  sessionId: string,
  history: ChatHistoryItem[],
  call: ToolCallState,
): Promise<ToolTicket> {
  const s = sessionFor(sessionId);
  const tool = call.toolCall.function.name;
  const args = call.parsedArgs ?? {};
  const now = Date.now();
  const key = operationKey(tool, args);
  const ticket = (
    decision: ToolDecision,
    v?: string,
    done = () => {},
  ): ToolTicket => ({ decision, version: v, done });

  if (tool === T.SaveTaskState) {
    const message = saveFindings(s, args, now);
    return ticket(message ? { action: "refuse", message } : { action: "run" });
  }
  if (tool === T.GetTaskState) await flushTasks();
  if (tool === T.UpdatePlan) return ticket(provenPlan(s, args));
  if (BOOKKEEPING.has(tool)) return ticket({ action: "run" });

  // the state before something with side effects is on disk before it happens
  if (call.tool && !call.tool.readonly) await flushTasks();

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
  if (!scopeOf(tool, args)) return ticket({ action: "run" });

  // the same question asked twice in one step: the second waits for the first
  for (let first = s.inFlight.get(key); first; first = s.inFlight.get(key))
    await first;
  let release = () => {};
  s.inFlight.set(key, new Promise<void>((resolve) => (release = resolve)));
  const done = () => {
    s.inFlight.delete(key);
    release();
  };

  const { version: v, watched } = await currentVersion(m, tool, args);
  let decision: ToolDecision = { action: "run" };
  if (v !== undefined) {
    const known = s.registry.decide(tool, args, v, {
      epoch: epochOf(s, history),
      strict: !!s.loop,
      freshSince: s.wantsFresh ? s.messageAt : undefined,
      watched,
      now,
    });
    if (known.action === "reuse") {
      decision = {
        action: "answer",
        output: withNote(
          known.items,
          `[Already known and unchanged, so nothing was run: ${known.summary}. This is the kept result; do not ask for it again.]`,
        ),
      };
      repeated(s, key, "reused", known.summary, now);
    } else if (known.action === "block") {
      decision = {
        action: "answer",
        output: [
          {
            name: "Already known",
            description: `${tool}: not run again`,
            content: blockedText(s, tool, known.summary, known.times),
          },
        ],
      };
      repeated(s, key, "blocked", known.summary, now);
    } else if (known.action === "narrow") {
      const [a, b] = known.known;
      decision = {
        action: "run",
        args: { ...args, startLine: known.startLine, endLine: known.endLine },
        note: `[Lines ${a}-${b} of this file were already returned above and are unchanged; only lines ${known.startLine}-${known.endLine} were read.]`,
      };
      if (s.ledger) s.ledger.metrics.linesNotReread += b - a + 1;
    }
    if (decision.action === "answer" && /^read_file/.test(tool) && s.ledger) {
      const m2 = /lines (\d+)-(\d+)/.exec(
        "summary" in known ? known.summary : "",
      );
      if (m2)
        s.ledger.metrics.linesNotReread += Number(m2[2]) - Number(m2[1]) + 1;
    }
  }
  return ticket(decision, v, done);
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
    .map((e) => `- ${e.tool}: ${e.summary}`);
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
}

function repeated(
  s: Session,
  key: string,
  outcome: "reused" | "blocked",
  summary: string,
  now: number,
) {
  if (s.ledger)
    recordRepeat(
      s.ledger,
      key,
      outcome === "reused" ? "reused" : "prevented",
      now,
    );
  push(s, { key, outcome, progress: false, summary }, now);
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

  const key = operationKey(tool, args);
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
    }
    return output;
  }

  const effective = ticket.decision.args ?? args;
  const content = renderContextItems(items);
  // which repository was meant depended on the open file: not the same question next time
  const reusable = !/· chosen by open file/.test(content);
  const complete = items;
  if (tool === T.ReadSymbol && ticket.version) {
    const short = s.registry.withoutShown(args, ticket.version, items, {
      epoch: epochOf(s, history),
    });
    items = short.items;
    if (t) t.metrics.linesNotReread += short.left;
  }
  const { novel, summary } = s.registry.record(
    tool,
    effective,
    reusable ? ticket.version : undefined,
    complete,
    { epoch: epochOf(s, history), now },
  );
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
    const repo = /^repo: \S+ at (\/[^·\n]*?)(?: ·|$)/m.exec(content)?.[1];
    if (repo && !t.repo) t.repo = repo.trim();
    recordOp(
      t,
      {
        key,
        tool,
        target: targetOf(tool, args),
        status: "ok",
        summary: summary || summarizeResult(tool, args, items),
        version: ticket.version?.slice(0, 80),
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
  if (s.ledger) {
    setLedgerStatus(s.ledger, "abandoned", now);
    scheduleSave(s.ledger);
  }
  s.ledger = ledger;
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
  if (status && setLedgerStatus(t, status, now)) {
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
  const { done } = completion(t);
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

  const epoch = epochOf(s, history);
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
      s.registry.record(T.ReadFile, args, now.version, items, {
        epoch,
        now: Date.now(),
      });
      const same = version && now.version?.slice(0, 80) === version;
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
    content: `Code this unfinished task had already read, loaded from disk just now. It is current: go on from here and do not read these lines again.\n${parts.join("\n\n")}`,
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

/** Every so many operations without a recorded conclusion, one line asks for it. */
const RECORD_NOTE_FROM_OPS = 6;
const READY_NOTE_AFTER = 2;
const READY_INSIST_AFTER = 5;

/** What the model is told about its task at the end of a request, or "". */
export function taskNote(sessionId: string): string {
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
  if (
    !s.takenOver &&
    !s.loop &&
    !s.editNote &&
    t.changes.every((c) => c.found?.onDisk !== false) &&
    t.ops.length < BRIEF_FROM_OPS
  )
    return "";
  const parts = [renderBrief(t, s.takenOver)];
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
  return sessions.get(sessionId)?.registry.has(tool, args)?.summary;
}
