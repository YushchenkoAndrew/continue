/**
 * What became of every tool call: who asked for what is in the conversation, this is about how the
 * calls themselves went. Names, ids, times and fixed words only: no arguments, no paths, no output,
 * no error texts. In memory; the totals of a task are kept in its ledger.
 */
import { ContinueErrorReason as Reason } from "./errors";

/** Why a call did not end well. */
export type ErrorCategory =
  | "invalid-arguments"
  | "not-offered"
  | "missing"
  | "ambiguous"
  | "not-allowed"
  | "stale"
  | "conflict"
  | "repeated"
  | "unsupported"
  | "timed-out"
  | "cancelled"
  | "process"
  | "failed"
  | "internal";

const OF_REASON: Partial<Record<Reason, ErrorCategory>> = {
  [Reason.InvalidArguments]: "invalid-arguments",
  [Reason.InvalidLineNumber]: "invalid-arguments",
  [Reason.FileNotFound]: "missing",
  [Reason.DirectoryNotFound]: "missing",
  [Reason.ParentDirectoryNotFound]: "missing",
  [Reason.RuleNotFound]: "missing",
  [Reason.SkillNotFound]: "missing",
  [Reason.FindAndReplaceOldStringNotFound]: "missing",
  [Reason.FindAndReplaceMultipleOccurrences]: "ambiguous",
  [Reason.AmbiguousPath]: "ambiguous",
  [Reason.FileIsSecurityConcern]: "not-allowed",
  [Reason.EditToolFileNotRead]: "stale",
  [Reason.FileAlreadyExists]: "conflict",
  [Reason.FileTooLarge]: "unsupported",
  [Reason.NotSupported]: "unsupported",
  [Reason.CommandNotAvailableInRemote]: "unsupported",
  [Reason.CommandExecutionFailed]: "process",
  [Reason.TimedOut]: "timed-out",
  [Reason.Cancelled]: "cancelled",
  [Reason.Unknown]: "internal",
};

export const categoryOf = (reason: Reason | undefined): ErrorCategory =>
  OF_REASON[reason ?? Reason.Unspecified] ??
  (/^(find_and_replace|multi_edit)/.test(reason ?? "")
    ? "invalid-arguments"
    : "failed");

export const COUNTERS = [
  "requested",
  "validated",
  "executed",
  "failed",
  "rejected",
  "refused",
  "cancelled",
  "timedOut",
  "duplicatesPrevented",
  "readsTogether",
  "writeConflicts",
  "staleFound",
  "plansInvalidated",
  "processesEnded",
  "testsUnread",
] as const;
export type Counter = (typeof COUNTERS)[number];
export type Counts = Partial<Record<Counter, number>>;

/** What core knows about a call and its result does not say. */
export interface CallFacts {
  timedOut?: boolean;
  /** Processes ended with it, or because it was stopped. */
  processesEnded?: number;
}

export interface CallRecord {
  id: string;
  tool: string;
  askedAt: number;
  startedAt?: number;
  ms?: number;
  status:
    | "asked"
    | "running"
    | "done"
    /** Answered with what was known; the tool did not run. */
    | "reused"
    | "failed"
    /** Not run, by a check of ours. */
    | "refused"
    /** Not run, by the user. */
    | "rejected"
    | "cancelled";
  approval: "not needed" | "by hand" | "waiting" | "rejected";
  valid?: boolean;
  category?: ErrorCategory;
  partial?: boolean;
  readonly?: boolean;
}

const MAX_CALLS = 200;
const MAX_SESSIONS = 20;

interface Session {
  counts: Counts;
  calls: Map<string, CallRecord>;
}

export class ToolHealth {
  private sessions = new Map<string, Session>();
  /** Told about every change of a counter, to keep it with the task. */
  onCount: ((session: string, counter: Counter, n: number) => void) | undefined;

  constructor(private readonly now: () => number = Date.now) {}

  private of(id: string): Session {
    let s = this.sessions.get(id);
    if (!s) {
      s = { counts: {}, calls: new Map() };
      this.sessions.set(id, s);
      if (this.sessions.size > MAX_SESSIONS)
        this.sessions.delete(this.sessions.keys().next().value!);
    }
    return s;
  }

  count(session: string, counter: Counter, n = 1) {
    if (n === 0) return;
    const { counts } = this.of(session);
    counts[counter] = (counts[counter] ?? 0) + n;
    this.onCount?.(session, counter, n);
  }

  asked(session: string, id: string, tool: string, readonly?: boolean) {
    const { calls } = this.of(session);
    if (calls.has(id)) return;
    calls.set(id, {
      id,
      tool,
      askedAt: this.now(),
      status: "asked",
      approval: "not needed",
      readonly,
    });
    if (calls.size > MAX_CALLS) calls.delete(calls.keys().next().value!);
    this.count(session, "requested");
  }

  /** Its arguments are right and it may be run, as far as it is up to us. */
  validated(session: string, id: string, approval: CallRecord["approval"]) {
    const c = this.of(session).calls.get(id);
    if (!c || c.status !== "asked" || c.valid) return;
    c.valid = true;
    c.approval = approval;
    this.count(session, "validated");
  }

  /** Why the end that follows is what it is. */
  because(session: string, id: string, category: ErrorCategory) {
    const c = this.of(session).calls.get(id);
    if (c && !c.category) c.category = category;
    if (category === "conflict") this.count(session, "writeConflicts");
    if (category === "stale") this.count(session, "staleFound");
    if (category === "repeated") this.count(session, "duplicatesPrevented");
  }

  /** Taken out of the queue: checked once more, then run (or not, see `ran`). */
  started(session: string, id: string) {
    const c = this.of(session).calls.get(id);
    if (c?.approval === "waiting") c.approval = "by hand";
  }

  /** From here on it does what it does. */
  ran(session: string, id: string) {
    const s = this.of(session);
    const c = s.calls.get(id);
    if (!c || c.status !== "asked") return;
    c.status = "running";
    c.startedAt = this.now();
    this.count(session, "executed");
    if (
      c.readonly &&
      [...s.calls.values()].some(
        (o) => o !== c && o.readonly && o.status === "running",
      )
    )
      this.count(session, "readsTogether");
  }

  /** Nothing was run: what would run now is not what was approved, and waits for the user again. */
  asksAgain(session: string, id: string) {
    const c = this.of(session).calls.get(id);
    if (c) {
      c.status = "asked";
      c.startedAt = undefined;
      c.approval = "waiting";
      // it did not run after all
      this.count(session, "executed", -1);
    }
    this.count(session, "plansInvalidated");
  }

  facts(session: string, id: string, f: CallFacts & { partial?: boolean }) {
    const c = this.of(session).calls.get(id);
    if (f.processesEnded)
      this.count(session, "processesEnded", f.processesEnded);
    if (c && f.partial) c.partial = true;
    if (f.timedOut) {
      if (c) c.category = "timed-out";
      this.count(session, "timedOut");
    }
  }

  ended(
    session: string,
    id: string,
    how: "done" | "failed" | "cancelled",
    byUser = false,
    /** It ran as far as a diff the user decides about. */
    reviewed = false,
  ) {
    const c = this.of(session).calls.get(id);
    if (!c || (c.status !== "asked" && c.status !== "running")) return;
    const ran = c.startedAt !== undefined;
    c.status =
      how === "done"
        ? ran
          ? "done"
          : "reused"
        : how === "failed"
          ? ran
            ? "failed"
            : "refused"
          : byUser && (!ran || reviewed)
            ? "rejected"
            : "cancelled";
    if (ran) c.ms = this.now() - c.startedAt!;
    if (c.status === "rejected") c.approval = "rejected";
    if (c.status === "failed") c.category ??= "failed";
    if (c.status === "refused") c.category ??= "not-allowed";
    if (c.status === "cancelled") c.category = "cancelled";
    const counter = {
      done: undefined,
      reused: undefined,
      failed: "failed",
      refused: "refused",
      rejected: "rejected",
      cancelled: "cancelled",
    } as const;
    const n = counter[c.status];
    if (n) this.count(session, n);
  }

  record(session: string, id: string): CallRecord | undefined {
    return this.of(session).calls.get(id);
  }

  report(session: string): { counts: Counts; calls: CallRecord[] } {
    const { counts, calls } = this.of(session);
    return { counts: { ...counts }, calls: [...calls.values()] };
  }

  all(): Record<string, ReturnType<ToolHealth["report"]>> {
    return Object.fromEntries(
      [...this.sessions.keys()].map((id) => [id, this.report(id)]),
    );
  }
}

export const toolHealth = new ToolHealth();

const LABELS: Record<Counter, string> = {
  requested: "asked for",
  validated: "valid",
  executed: "run",
  failed: "failed",
  refused: "refused before they ran",
  rejected: "rejected by the user",
  cancelled: "stopped",
  timedOut: "timed out",
  duplicatesPrevented: "repeats not run",
  readsTogether: "reads that ran next to another",
  writeConflicts: "edits in conflict",
  staleFound: "edits based on an old version",
  plansInvalidated: "approvals that no longer held",
  processesEnded: "processes ended",
  testsUnread: "test results not understood",
};

/** One line; counters that are zero are left out, so the line says what happened. */
export function renderCounts(counts: Counts | undefined): string | undefined {
  if (!counts?.requested) return undefined;
  return `Calls: ${COUNTERS.filter((c) => counts[c])
    .map((c) => `${counts[c]} ${LABELS[c]}`)
    .join(", ")}`;
}
