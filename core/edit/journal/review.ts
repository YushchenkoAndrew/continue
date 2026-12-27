/**
 * What an inline (red/green) review left behind, attributed: the AI's part of the difference
 * between the file before and after, never what the user typed while deciding.
 */
import { computeHunks, sameHunk } from "./hunks";
import type { NewOperation } from "./store";

export interface ReviewedTexts {
  /** the file when the review started */
  before: string;
  /** what accepting everything would have produced */
  proposed: string;
  /** the file when the review was decided */
  decided: string;
  /** the file after saving (format on save), when it was saved */
  saved?: string;
}

export function reviewOperation(
  uri: string,
  { before, proposed, decided, saved }: ReviewedTexts,
): NewOperation | undefined {
  const wanted = computeHunks(before, proposed);
  const actual = computeHunks(before, decided);
  const ours = actual.filter((h) => wanted.some((w) => sameHunk(h, w)));
  const typed = actual.length - ours.length;

  if (ours.length === 0) {
    if (wanted.length === 0) return undefined;
    return {
      type: "modify",
      uri,
      status: "rejected",
      before,
      after: proposed,
    };
  }
  if (typed > 0) {
    return {
      type: "modify",
      uri,
      status: "applied",
      before,
      after: decided,
      hunks: ours,
      partial: true,
      note: "some lines were edited by hand during the review; only the untouched blocks can be reverted",
    };
  }
  return {
    type: "modify",
    uri,
    status: "applied",
    before,
    after: saved ?? decided,
    note:
      ours.length < wanted.length
        ? "only part of the proposed change was accepted"
        : undefined,
  };
}
