/**
 * An edit tool computes the whole new text of a file from the text it read. The file may have
 * been typed into since. Writing the computed text would silently undo that typing, so only the
 * tool's changes are carried over, and only where their place is unmistakable.
 */
import {
  applyResolved,
  ConflictReason,
  createProposal,
  resolveProposal,
} from "../proposal/proposal";

import { lineChanges } from "./hunks";

/** Reads of files that are not open stop at this many bytes (VsCodeIde.readFile). */
const TRUNCATED_AT = 90_000;

export type Rebased =
  | { ok: true; content: string; moved: boolean }
  | { ok: false; reason: ConflictReason | "read-truncated" };

export function rebaseEdit(
  base: string,
  content: string,
  current: string,
): Rebased {
  if (current === base) return { ok: true, content, moved: false };
  const changes = lineChanges(base, content);
  if (
    base.length >= TRUNCATED_AT &&
    current.startsWith(base) &&
    // a change at the cut would land in the middle of the real file
    changes.some((c) => c.end > base.lastIndexOf("\n"))
  ) {
    return { ok: false, reason: "read-truncated" };
  }
  const proposal = createProposal(base, {
    uri: "",
    version: 0,
    kind: "patch",
    changes,
  });
  const res = resolveProposal(proposal, current, 0);
  if (res.status === "conflict") return { ok: false, reason: res.reason };
  return {
    ok: true,
    content:
      res.status === "noop" ? current : applyResolved(current, res.changes),
    moved: true,
  };
}
