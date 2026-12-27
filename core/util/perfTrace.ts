/**
 * Lightweight per-request performance tracing.
 *
 * One trace covers one user request ("turn"): everything from submit until the agent goes idle,
 * including every model step and tool call in between. It records durations per stage and a few
 * counters, nothing else: no prompts, no completions, no file contents, no credentials. File reads
 * are tracked by a short hash of the URI (to count repeats), never by name.
 *
 * Pure TypeScript without Node or DOM dependencies, so the GUI and core can both import it.
 * Finished traces stay in a small ring buffer; nothing is written to disk and nothing is sent.
 */

export type PerfStage =
  | "preprocess" // editor content, context providers, task-context preparation
  | "prep" // building system message, tools and messages for one model step
  | "compile" // llm/compileChat round trip (token counting, pruning)
  | "wait" // between compile and the request being sent (auto compaction, abort checks)
  | "ttft" // request sent -> first streamed chunk
  | "generate" // first chunk -> stream end
  | "reduce" // synchronous Redux reducer time for streamed chunks
  | "toolGuard" // checks before a tool runs (edit ordering, stale file, repeat refusals)
  | "tool" // tool execution as seen by the GUI (round trip)
  | "toolCore" // tool execution as seen by core (subset of "tool")
  | "toolResult" // bookkeeping after a tool finished, before the next model request
  | "persist" // saving the conversation
  | "apply" // applying an edit: from starting it until the diff is ready in the editor
  | "betweenSteps" // model finished a step -> next model request is sent (tools + bookkeeping)
  | "uiBlocked"; // main-thread long tasks (>50 ms) during the request

/** Kinds of work whose overlapping intervals are merged into wall-clock time. */
export type PerfSpanKind = "tool" | "toolGuard" | "ipc";

export type PerfCounter =
  | "llmRequests"
  | "toolCalls"
  | "toolErrors"
  | "fileReads"
  | "repeatedFileReads"
  | "promptChars"
  | "cacheHits"
  | "cacheMisses"
  | "retries"
  | "cancellations"
  | "ipcCalls"
  | "streamChunks"
  | "streamFlushes";

export interface StageStat {
  ms: number;
  n: number;
  max: number;
}

export interface PerfTrace {
  id: string;
  /**
   * A trace covers one stretch of active work. When the agent stops to wait for you (tool
   * approval, diff review) it ends, and your answer starts the next segment of the same turn.
   */
  turnId: string;
  segment: number;
  /** time between the previous segment of this turn and this one: spent waiting for the user */
  waitedForUserMs?: number;
  sessionId: string;
  startedAt: number; // epoch ms
  endedAt?: number;
  totalMs?: number;
  stages: Partial<Record<PerfStage, StageStat>>;
  counters: Partial<Record<PerfCounter, number>>;
  /** per tool name: calls and total ms (names only) */
  tools: Record<string, { n: number; ms: number }>;
  /** per IPC message type (GUI <-> extension): calls and summed ms (names only) */
  ipc: Record<string, { n: number; ms: number }>;
  /** work that happened while the agent was stopped for you (e.g. building the diff you review) */
  carried?: Partial<Record<PerfStage, number>>;
  /** wall-clock time with at least one operation of the kind running (parallel work counted once) */
  walls: Partial<Record<PerfSpanKind, number>>;
}

const MAX_TRACES = 20;

const now = (): number =>
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();

let seq = 0;

interface Open {
  trace: PerfTrace;
  t0: number;
  reads: Set<string>;
  spans: Partial<Record<PerfSpanKind, [number, number][]>>;
  lastStepEnd?: number;
}

const MAX_SPANS = 4000;

/** Total length of the union of intervals. */
export function unionMs(spans: [number, number][]): number {
  if (!spans.length) return 0;
  const s = [...spans].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [cs, ce] = s[0];
  for (let i = 1; i < s.length; i++) {
    const [a, b] = s[i];
    if (a <= ce) {
      if (b > ce) ce = b;
    } else {
      total += ce - cs;
      cs = a;
      ce = b;
    }
  }
  return total + (ce - cs);
}

export const perfNow = now;

function shortHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

class PerfRegistry {
  private open = new Map<string, Open>();
  private done: PerfTrace[] = [];
  private listeners = new Set<() => void>();
  private version = 0;
  /** session that most recently had an open trace; long tasks are attributed to it */
  private activeSession: string | undefined;
  /** last finished segment per session, to link the next one to the same turn */
  private carried = new Map<string, Partial<Record<PerfStage, number>>>();
  private editStart = new Map<string, number>();
  private lastEnded = new Map<
    string,
    { turnId: string; segment: number; at: number }
  >();

  /** Starts a new trace for the session, closing a trace left open by an earlier request. */
  begin(sessionId: string): string {
    this.end(sessionId);
    this.lastEnded.delete(sessionId);
    return this.start(sessionId);
  }

  private start(
    sessionId: string,
    cont?: { turnId: string; segment: number; waited: number },
  ): string {
    const id = `${Date.now().toString(36)}-${(++seq).toString(36)}`;
    this.open.set(sessionId, {
      trace: {
        id,
        turnId: cont?.turnId ?? id,
        segment: cont?.segment ?? 1,
        waitedForUserMs: cont?.waited,
        sessionId,
        startedAt: Date.now(),
        stages: {},
        counters: {},
        tools: {},
        ipc: {},
        walls: {},
        carried: this.carried.get(sessionId),
      },
      t0: now(),
      reads: new Set(),
      spans: {},
    });
    this.carried.delete(sessionId);
    this.activeSession = sessionId;
    return id;
  }

  /** Time spent while no trace was open (the agent waits for you); shown with the next segment. */
  carry(sessionId: string, name: PerfStage, ms: number): void {
    if (!(ms >= 0)) return;
    const c = this.carried.get(sessionId) ?? {};
    c[name] = (c[name] ?? 0) + ms;
    this.carried.set(sessionId, c);
  }

  /**
   * The open trace of the session. When none is open (the agent had stopped for a tool approval or
   * a diff review and you answered) the next segment of the same turn starts.
   */
  ensure(sessionId: string): string {
    const open = this.open.get(sessionId);
    if (open) {
      this.activeSession = sessionId;
      return open.trace.id;
    }
    const prev = this.lastEnded.get(sessionId);
    return this.start(
      sessionId,
      prev && {
        turnId: prev.turnId,
        segment: prev.segment + 1,
        waited: Math.max(0, now() - prev.at),
      },
    );
  }

  currentId(sessionId: string): string | undefined {
    return this.open.get(sessionId)?.trace.id;
  }

  stage(sessionId: string, name: PerfStage, ms: number): void {
    const o = this.open.get(sessionId);
    if (!o || !(ms >= 0)) return;
    const s = (o.trace.stages[name] ??= { ms: 0, n: 0, max: 0 });
    s.ms += ms;
    s.n += 1;
    if (ms > s.max) s.max = ms;
  }

  /** Times an async function into a stage; works without an open trace (just runs it). */
  async time<T>(
    sessionId: string,
    name: PerfStage,
    fn: () => Promise<T>,
  ): Promise<T> {
    const t = now();
    try {
      return await fn();
    } finally {
      this.stage(sessionId, name, now() - t);
    }
  }

  count(sessionId: string, name: PerfCounter, n = 1): void {
    const o = this.open.get(sessionId);
    if (!o) return;
    o.trace.counters[name] = (o.trace.counters[name] ?? 0) + n;
  }

  tool(sessionId: string, toolName: string, ms: number): void {
    const o = this.open.get(sessionId);
    if (!o) return;
    const t = (o.trace.tools[toolName] ??= { n: 0, ms: 0 });
    t.n += 1;
    t.ms += ms;
  }

  /** Records an interval of work; overlapping intervals of one kind are merged when the trace ends. */
  span(sessionId: string, kind: PerfSpanKind, t0: number, t1: number): void {
    const o = this.open.get(sessionId);
    if (!o || !(t1 >= t0)) return;
    const list = (o.spans[kind] ??= []);
    if (list.length < MAX_SPANS) list.push([t0, t1]);
  }

  /** One GUI <-> extension message, attributed to the session that is currently being traced. */
  ipcCall(method: string, t0: number, t1: number): void {
    const sessionId = this.activeSession;
    const o = sessionId ? this.open.get(sessionId) : undefined;
    if (!sessionId || !o) return;
    const e = (o.trace.ipc[method] ??= { n: 0, ms: 0 });
    e.n += 1;
    e.ms += Math.max(0, t1 - t0);
    this.count(sessionId, "ipcCalls");
    this.span(sessionId, "ipc", t0, t1);
  }

  /** An edit was handed to the editor: the diff is not ready yet. */
  markEdit(toolCallId: string): void {
    this.editStart.set(toolCallId, now());
    while (this.editStart.size > 50) {
      const oldest = this.editStart.keys().next().value;
      if (oldest === undefined) break;
      this.editStart.delete(oldest);
    }
  }

  /** The diff of an edit is ready for review. Your review time after this point is never counted. */
  editReady(sessionId: string, toolCallId: string): void {
    const t = this.editStart.get(toolCallId);
    if (t === undefined) return;
    this.editStart.delete(toolCallId);
    const ms = now() - t;
    if (this.open.has(sessionId)) this.stage(sessionId, "apply", ms);
    else this.carry(sessionId, "apply", ms);
  }

  /** A model step ended (stream finished). */
  stepEnd(sessionId: string): void {
    const o = this.open.get(sessionId);
    if (o) o.lastStepEnd = now();
  }

  /** The next model request is about to be sent: the time since the last step ended is the gap. */
  stepStart(sessionId: string): void {
    const o = this.open.get(sessionId);
    if (!o || o.lastStepEnd === undefined) return;
    this.stage(sessionId, "betweenSteps", now() - o.lastStepEnd);
    o.lastStepEnd = undefined;
  }

  /** Records a file read by the GUI side. A second read of the same URI counts as repeated. */
  fileRead(sessionId: string, uri: string): void {
    const o = this.open.get(sessionId);
    if (!o) return;
    const key = shortHash(uri);
    this.count(sessionId, "fileReads");
    if (o.reads.has(key)) this.count(sessionId, "repeatedFileReads");
    else o.reads.add(key);
  }

  /** Main-thread long task, attributed to the session that is currently being traced. */
  longTask(ms: number): void {
    if (this.activeSession) this.stage(this.activeSession, "uiBlocked", ms);
  }

  end(sessionId: string): PerfTrace | undefined {
    const o = this.open.get(sessionId);
    if (!o) return undefined;
    this.open.delete(sessionId);
    o.trace.endedAt = Date.now();
    const t1 = now();
    o.trace.totalMs = t1 - o.t0;
    for (const [kind, spans] of Object.entries(o.spans)) {
      if (spans?.length) o.trace.walls[kind as PerfSpanKind] = unionMs(spans);
    }
    this.lastEnded.set(sessionId, {
      turnId: o.trace.turnId,
      segment: o.trace.segment,
      at: t1,
    });
    this.done.push(o.trace);
    if (this.done.length > MAX_TRACES) this.done.shift();
    this.version++;
    for (const l of this.listeners) l();
    return o.trace;
  }

  /** Newest finished trace (of the session when given). */
  last(sessionId?: string): PerfTrace | undefined {
    for (let i = this.done.length - 1; i >= 0; i--) {
      if (!sessionId || this.done[i].sessionId === sessionId)
        return this.done[i];
    }
    return undefined;
  }

  all(): PerfTrace[] {
    return [...this.done];
  }

  getVersion(): number {
    return this.version;
  }

  subscribe(l: () => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  /** For tests. */
  reset(): void {
    this.open.clear();
    this.carried.clear();
    this.editStart.clear();
    this.lastEnded.clear();
    this.done = [];
    this.version++;
    seq = 0;
  }
}

export const perf = new PerfRegistry();

// ---------------------------------------------------------------------------------------------
// Formatting

const fmtMs = (ms: number): string =>
  ms >= 10_000
    ? `${(ms / 1000).toFixed(1)}s`
    : ms >= 1000
      ? `${(ms / 1000).toFixed(2)}s`
      : `${Math.round(ms)}ms`;

const STAGE_LABEL: Record<PerfStage, string> = {
  preprocess: "preprocessing + context",
  prep: "prompt construction",
  compile: "token count / prune",
  wait: "wait before dispatch",
  ttft: "model first token",
  generate: "model generation",
  reduce: "state updates (reducers)",
  toolGuard: "tool pre-checks (cumulative)",
  tool: "tool execution (cumulative)",
  toolCore: "  of which in core",
  toolResult: "tool-result handling",
  persist: "saving conversation",
  apply: "edit start (editor)",
  betweenSteps: "between model steps",
  uiBlocked: "UI main thread blocked",
};

const STAGE_ORDER: PerfStage[] = [
  "preprocess",
  "prep",
  "compile",
  "wait",
  "ttft",
  "generate",
  "betweenSteps",
  "toolGuard",
  "tool",
  "toolCore",
  "toolResult",
  "apply",
  "persist",
  "reduce",
  "uiBlocked",
];

export function modelMs(t: PerfTrace): number {
  return (t.stages.ttft?.ms ?? 0) + (t.stages.generate?.ms ?? 0);
}

/** Wall-clock time spent on tools: parallel calls count once. */
export function toolWallMs(t: PerfTrace): number {
  return t.walls.tool ?? t.stages.tool?.ms ?? 0;
}

/**
 * Everything on the critical path that is neither the model nor a tool: preparing context and
 * prompts, token counting, guards, bookkeeping, saving, GUI work. Computed as what is left of
 * the wall-clock total, so parallel work is never added up into it.
 */
export function overheadMs(t: PerfTrace): number {
  return Math.max(0, (t.totalMs ?? 0) - modelMs(t) - toolWallMs(t));
}

export interface PerfSummary {
  headline: string;
  lines: string[];
}

const pct = (ms: number, total: number): string =>
  total > 0 ? ` (${Math.round((ms / total) * 100)}%)` : "";

export function summarizeTrace(t: PerfTrace): PerfSummary {
  const total = t.totalMs ?? 0;
  const c = t.counters;
  const model = modelMs(t);
  const toolWall = toolWallMs(t);
  const toolSum = t.stages.tool?.ms ?? 0;
  const over = overheadMs(t);
  const headline =
    `${fmtMs(total)} active · model ${fmtMs(model)} · tools ${fmtMs(toolWall)} · ` +
    `extension ${fmtMs(over)} · ${c.llmRequests ?? 0} LLM req · ${c.toolCalls ?? 0} tool calls · ${c.ipcCalls ?? 0} IPC`;

  const lines: string[] = [
    `request ${t.id} (turn ${t.turnId}, segment ${t.segment}` +
      (t.waitedForUserMs !== undefined
        ? `, ${fmtMs(t.waitedForUserMs)} since the previous segment, waiting for you`
        : "") +
      `)`,
    `wall-clock ${fmtMs(total)} = model ${fmtMs(model)}${pct(model, total)} + tools ${fmtMs(toolWall)}${pct(toolWall, total)}` +
      ` + extension/GUI ${fmtMs(over)}${pct(over, total)}`,
  ];
  if (toolSum > toolWall * 1.05 + 1) {
    lines.push(
      `tools ran in parallel: ${fmtMs(toolSum)} cumulative, ${fmtMs(toolWall)} on the clock`,
    );
  }
  for (const s of STAGE_ORDER) {
    const st = t.stages[s];
    if (!st) continue;
    lines.push(
      `${STAGE_LABEL[s].padEnd(30)} ${fmtMs(st.ms).padStart(8)}` +
        (s === "toolCore" || s === "reduce" || s === "uiBlocked"
          ? ""
          : pct(st.ms, total)) +
        (st.n > 1 ? `  x${st.n}, max ${fmtMs(st.max)}` : ""),
    );
  }
  if (t.carried?.apply !== undefined) {
    lines.push(
      `${"edit ready in the editor".padEnd(30)} ${fmtMs(t.carried.apply).padStart(8)}  (happened while you were asked, not in the total)`,
    );
  }
  const ipcN = c.ipcCalls ?? 0;
  if (ipcN) {
    const sum = Object.values(t.ipc).reduce((a, v) => a + v.ms, 0);
    const top = Object.entries(t.ipc)
      .sort((a, b) => b[1].ms - a[1].ms)
      .slice(0, 4)
      .map(([n, v]) => `${n} x${v.n} ${fmtMs(v.ms)}`)
      .join(", ");
    lines.push(
      `IPC ${ipcN} calls: ${fmtMs(t.walls.ipc ?? sum)} on the clock, ${fmtMs(sum)} cumulative` +
        (top ? `  [${top}]` : ""),
    );
  }
  const counters: string[] = [];
  if (c.fileReads)
    counters.push(
      `file reads ${c.fileReads} (repeated ${c.repeatedFileReads ?? 0})`,
    );
  if (c.promptChars)
    counters.push(`prompt ~${Math.round(c.promptChars / 1000)}k chars`);
  if (c.cacheHits || c.cacheMisses)
    counters.push(`cache ${c.cacheHits ?? 0} hit / ${c.cacheMisses ?? 0} miss`);
  if (c.retries) counters.push(`retries ${c.retries}`);
  if (c.cancellations) counters.push(`cancelled ${c.cancellations}`);
  if (c.toolErrors) counters.push(`tool errors ${c.toolErrors}`);
  if (c.streamChunks)
    counters.push(
      `stream chunks ${c.streamChunks} -> ${c.streamFlushes ?? 0} flushes`,
    );
  if (counters.length) lines.push(counters.join(" · "));
  const toolNames = Object.entries(t.tools)
    .sort((a, b) => b[1].ms - a[1].ms)
    .slice(0, 5)
    .map(([n, v]) => `${n} x${v.n} ${fmtMs(v.ms)}`);
  if (toolNames.length) lines.push(`slowest tools: ${toolNames.join(", ")}`);
  return { headline, lines };
}

/** One row per trace with fixed units (ms), for pasting into a spreadsheet to compare runs. */
export function formatPerfCsv(traces: PerfTrace[]): string {
  const cols = [
    "id",
    "turn",
    "segment",
    "totalMs",
    "modelMs",
    "ttftMs",
    "generateMs",
    "toolWallMs",
    "toolCumulativeMs",
    "extensionMs",
    "betweenStepsMs",
    "toolResultMs",
    "applyMs",
    "persistMs",
    "uiBlockedMs",
    "ipcWallMs",
    "llmRequests",
    "toolCalls",
    "ipcCalls",
    "fileReads",
    "repeatedFileReads",
    "promptChars",
    "retries",
    "cancellations",
    "waitedForUserMs",
  ];
  const r = (n: number | undefined) => String(Math.round(n ?? 0));
  const rows = traces.map((t) =>
    [
      t.id,
      t.turnId,
      t.segment,
      r(t.totalMs),
      r(modelMs(t)),
      r(t.stages.ttft?.ms),
      r(t.stages.generate?.ms),
      r(toolWallMs(t)),
      r(t.stages.tool?.ms),
      r(overheadMs(t)),
      r(t.stages.betweenSteps?.ms),
      r(t.stages.toolResult?.ms),
      r(t.stages.apply?.ms),
      r(t.stages.persist?.ms),
      r(t.stages.uiBlocked?.ms),
      r(t.walls.ipc),
      t.counters.llmRequests ?? 0,
      t.counters.toolCalls ?? 0,
      t.counters.ipcCalls ?? 0,
      t.counters.fileReads ?? 0,
      t.counters.repeatedFileReads ?? 0,
      t.counters.promptChars ?? 0,
      t.counters.retries ?? 0,
      t.counters.cancellations ?? 0,
      r(t.waitedForUserMs),
    ].join(","),
  );
  return [cols.join(","), ...rows].join("\n");
}

/** Plain-text report of all kept traces, for copying out of the webview devtools. */
export function formatPerfReport(traces: PerfTrace[]): string {
  return traces
    .map((t) => {
      const s = summarizeTrace(t);
      return [s.headline, ...s.lines].join("\n");
    })
    .join("\n\n");
}
