/** The two sides to show for a recorded operation, or for everything a task did to a file. */
import { hashText, invertHunks } from "./hunks";
import type { Hunk, OperationRecord } from "./types";

export interface Sides {
  uri: string;
  path: string;
  before: string;
  after: string;
  /** only the recorded lines, not the whole file (it has changed since, or never did) */
  recordedOnly: boolean;
  /** shown after the file name */
  label: string;
}

const GAP = "\n⋯\n";

function excerpt(hunks: Hunk[], side: "before" | "after"): string {
  return hunks
    .map((h) => [...h.ctxBefore, ...h[side], ...h.ctxAfter].join("\n"))
    .join(GAP);
}

function labelOf(op: OperationRecord): string {
  switch (op.status) {
    case "applied":
      return op.type === "modify" ? "" : `${op.type}d`;
    case "reverted":
      return "reverted";
    default:
      return `proposed, not applied: ${op.status}`;
  }
}

/** `current` is the file as it is now (undefined when there is none). */
export function operationSides(
  op: OperationRecord,
  current: string | undefined,
): Sides {
  const base = {
    uri: op.toUri ?? op.uri,
    path: op.path,
    label: labelOf(op),
    recordedOnly: false,
  };
  const unchanged =
    op.status === "applied" &&
    current !== undefined &&
    hashText(current) === op.afterHash;

  if (op.type === "rename") {
    return { ...base, before: current ?? "", after: current ?? "" };
  }
  if (unchanged && op.type === "create") {
    return { ...base, before: "", after: current! };
  }
  if (op.type === "delete" && op.deleted !== undefined) {
    return { ...base, before: op.deleted, after: "" };
  }
  if (unchanged && !op.partial && op.hunks.length) {
    const r = invertHunks(current!, op.hunks, true);
    if (r.ok) return { ...base, before: r.text, after: current! };
  }
  if (op.notStored) {
    const why =
      op.notStored === "sensitive"
        ? "(contents of this file are never stored)"
        : "(change too large to be stored)";
    return { ...base, before: "", after: why, recordedOnly: true };
  }
  return {
    ...base,
    before: excerpt(op.hunks, "before"),
    after: excerpt(op.hunks, "after"),
    recordedOnly: true,
    label: [base.label, "recorded lines only"].filter(Boolean).join(", "),
  };
}

/** One entry per file the task changed: the whole change when it can still be rebuilt. */
export async function taskSides(
  ops: OperationRecord[],
  read: (uri: string) => Promise<string | undefined>,
): Promise<Sides[]> {
  const byFile = new Map<string, OperationRecord[]>();
  for (const op of ops) {
    if (op.revertOf || op.internal) continue;
    if (op.status !== "applied" && op.status !== "reverted") continue;
    const uri = op.toUri ?? op.uri;
    byFile.set(uri, [...(byFile.get(uri) ?? []), op]);
  }
  const out: Sides[] = [];
  for (const [uri, list] of byFile) {
    const current = await read(uri);
    // undo them one by one, newest first; any step that cannot be rebuilt ends it
    let working = current;
    let exact = true;
    for (const op of [...list].reverse()) {
      const side = operationSides(op, working);
      if (op.status !== "applied" || side.recordedOnly) {
        exact = false;
        break;
      }
      working =
        op.type === "create"
          ? undefined
          : op.type === "rename"
            ? working
            : side.before;
    }
    const reverted = list.every((o) => o.status === "reverted");
    if (exact) {
      out.push({
        uri,
        path: list[0].path,
        before: working ?? "",
        after: current ?? "",
        recordedOnly: false,
        label: list[0].type === "create" ? "created" : "",
      });
    } else {
      const sides = list.map((op) => operationSides(op, undefined));
      out.push({
        uri,
        path: list[0].path,
        before: sides.map((s) => s.before).join(GAP),
        after: sides.map((s) => s.after).join(GAP),
        recordedOnly: true,
        label: reverted
          ? "reverted, recorded lines only"
          : "recorded lines only",
      });
    }
  }
  return out;
}
