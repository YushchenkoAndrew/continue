import type { ApplyState } from "core";
import {
  EditGroup,
  GroupStatus,
  RuntimeEdit,
  RuntimeState,
  editGroups,
  normPath,
} from "core/util/runtimeState";

/**
 * What the review toolbar shows, built from the open diffs and the runtime's edit groups. Pure:
 * no model, no IDE. The diffs themselves and the accept/reject actions stay what they were; this
 * only decides how the open diffs are grouped and labelled.
 */

export interface ReviewFile {
  /** URI or path as the diff reports it. */
  path: string;
  /** Open diffs of this file (accept/reject act on these only). */
  states: ApplyState[];
  /** The edit (tool call) that produced them, when the runtime knows it. */
  edit?: RuntimeEdit;
  /** "replace lines 12-14", "3 replacements", … */
  detail: string;
}

export interface ReviewSibling {
  label: string;
  decision: RuntimeEdit["decision"];
  userModified: boolean;
  /** Waiting for an earlier edit to the same file to be decided. */
  queued: boolean;
}

export interface ReviewGroup {
  id: string;
  title: string;
  status: GroupStatus;
  /** Open diffs awaiting a decision. */
  files: ReviewFile[];
  /** The group's other edits, already decided or not yet shown. */
  siblings: ReviewSibling[];
  /** Counts over the whole group, including decided ones. */
  total: number;
  decided: number;
}

function base(p: string): string {
  return normPath(p).split("/").pop() || p;
}

function groupTitle(g: EditGroup | undefined): string {
  if (!g) return "Edits";
  return g.stepNo
    ? `Step ${g.stepNo}${g.step ? `: ${g.step}` : ""}`
    : "This task";
}

/**
 * Groups the open diffs. Diffs whose edit is unknown (older sessions, edits started by the
 * user) form one group each file, with no label beyond the file name.
 */
export function buildReview(
  pending: ApplyState[],
  rt: RuntimeState | undefined,
): ReviewGroup[] {
  const groups = rt?.taskId ? editGroups(rt) : [];
  const byOp = new Map<string, { edit: RuntimeEdit; group: EditGroup }>();
  for (const g of groups)
    for (const e of g.edits) byOp.set(e.op, { edit: e, group: g });

  const out = new Map<string, ReviewGroup>();
  const fileKeys = new Map<string, ReviewFile>(); // group id|op|path → file
  for (const st of pending) {
    const known = st.toolCallId ? byOp.get(st.toolCallId) : undefined;
    const gid = known?.group.id ?? `file:${st.filepath ?? ""}`;
    let g = out.get(gid);
    if (!g) {
      g = {
        id: gid,
        title: known ? groupTitle(known.group) : base(st.filepath ?? ""),
        status: known?.group.status ?? "pending",
        files: [],
        siblings: [],
        total: known?.group.edits.length ?? 1,
        decided:
          known?.group.edits.filter((e) => e.decision !== "pending").length ??
          0,
      };
      out.set(gid, g);
    }
    const key = `${gid}|${st.toolCallId ?? ""}|${st.filepath ?? ""}`;
    let f = fileKeys.get(key);
    if (!f) {
      f = {
        path: st.filepath ?? "",
        states: [],
        edit: known?.edit,
        detail: known?.edit?.detail ?? "",
      };
      fileKeys.set(key, f);
      g.files.push(f);
    }
    f.states.push(st);
  }

  // the group's other edits: decided ones, and pending ones that have no open diff yet
  const open = new Set(
    pending.map((s) => s.toolCallId).filter(Boolean) as string[],
  );
  for (const g of groups) {
    const rg = out.get(g.id);
    if (!rg) continue;
    for (const e of g.edits) {
      if (open.has(e.op)) continue;
      rg.siblings.push({
        label: e.files.map(base).join(", ") || e.tool,
        decision: e.decision,
        userModified: e.userModified,
        queued: e.decision === "pending",
      });
    }
  }
  return [...out.values()];
}

const STATUS_LABEL: Record<GroupStatus, string> = {
  pending: "awaiting review",
  applied: "applied",
  partial: "partially applied",
  rejected: "not applied",
};

/** One line over the whole review: "3 files · 2 awaiting review". */
export function reviewOverview(groups: ReviewGroup[]): string {
  const files = groups.reduce((n, g) => n + g.files.length, 0);
  const waiting = groups.reduce(
    (n, g) => n + g.siblings.filter((s) => s.queued).length,
    0,
  );
  const parts = [`${files} file${files === 1 ? "" : "s"} to review`];
  if (waiting > 0) parts.push(`${waiting} more queued`);
  return parts.join(" · ");
}

export function groupStatusLabel(g: ReviewGroup): string {
  const decided = g.siblings.filter((s) => !s.queued);
  if (decided.length === 0) return `${g.decided}/${g.total} decided`;
  const bad = decided.some((s) => s.decision !== "accepted");
  return `${g.decided}/${g.total} decided${bad ? " · " + STATUS_LABEL[g.status] : ""}`;
}

/** A group needs a header only when it holds more than one edit. */
export function isTrivial(g: ReviewGroup): boolean {
  return g.total <= 1 && g.files.length <= 1 && g.siblings.length === 0;
}
