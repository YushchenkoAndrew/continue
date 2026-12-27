/**
 * What a completion request looked like when it was made, and whether a suggestion that arrives
 * later still belongs to the editor.
 *
 * VS Code cancels the request token when the user types or moves, which covers the common case.
 * What it does not cover is an answer that arrives after the document changed without the token
 * being cancelled (another extension, a formatter, a paste, a rename), and an answer that is
 * still correct although the user typed the first characters of it. Both are decided here, from
 * numbers and short text windows only, so the check is cheap enough to run on every answer.
 */

/** How many characters on each side of the cursor decide whether the context is "the same". */
const PREFIX_WINDOW = 160;
const SUFFIX_WINDOW = 80;

export interface RequestSnapshot {
  /** Increases with every request made by this provider. */
  generation: number;
  completionId: string;
  uri: string;
  /** Editor document version when the request was made. */
  version: number;
  line: number;
  character: number;
  hasSelection: boolean;
  /** The last characters before the cursor and the first characters after it. */
  prefixTail: string;
  suffixHead: string;
  /** Identifies model, template and options: a change of any of them invalidates the answer. */
  modelKey: string;
}

/** The editor state right now, in the same terms. */
export interface EditorState {
  uri: string;
  version: number;
  line: number;
  character: number;
  hasSelection: boolean;
  prefixTail: string;
  suffixHead: string;
  modelKey: string;
}

export type DiscardReason =
  | "newer-request"
  | "different-document"
  | "cursor-moved"
  | "selection-changed"
  | "text-near-cursor-changed"
  | "model-or-options-changed"
  | "typed-text-differs-from-suggestion";

export type Reconciliation =
  | {
      action: "show";
      completion: string;
      typedAhead: number;
      versionChanged: boolean;
    }
  | { action: "discard"; reason: DiscardReason };

export function tails(
  textBefore: string,
  textAfter: string,
): { prefixTail: string; suffixHead: string } {
  return {
    prefixTail: textBefore.slice(-PREFIX_WINDOW),
    suffixHead: textAfter.slice(0, SUFFIX_WINDOW),
  };
}

/**
 * Decide what to do with `completion`, which was generated for `snapshot`, given the editor
 * state `now` and the number of the newest request.
 *
 *  - another request has started, another document is active, the cursor moved, a selection
 *    appeared, the model changed: discard.
 *  - text far away changed (the version differs but the windows around the cursor are the
 *    same): still valid, show it.
 *  - the user typed the first characters of the suggestion: show the rest.
 *  - anything else near the cursor changed: discard.
 */
export function reconcile(
  snapshot: RequestSnapshot,
  now: EditorState,
  completion: string,
  newestGeneration: number,
): Reconciliation {
  if (newestGeneration > snapshot.generation) {
    return { action: "discard", reason: "newer-request" };
  }
  if (now.uri !== snapshot.uri) {
    return { action: "discard", reason: "different-document" };
  }
  if (now.modelKey !== snapshot.modelKey) {
    return { action: "discard", reason: "model-or-options-changed" };
  }
  if (now.hasSelection !== snapshot.hasSelection) {
    return { action: "discard", reason: "selection-changed" };
  }

  const versionChanged = now.version !== snapshot.version;
  const sameCursor =
    now.line === snapshot.line && now.character === snapshot.character;

  if (!versionChanged) {
    return sameCursor
      ? { action: "show", completion, typedAhead: 0, versionChanged: false }
      : { action: "discard", reason: "cursor-moved" };
  }

  // The document changed. If the cursor and the text around it are exactly as before, the change
  // was elsewhere and the suggestion still applies.
  if (
    sameCursor &&
    now.prefixTail === snapshot.prefixTail &&
    now.suffixHead === snapshot.suffixHead
  ) {
    return { action: "show", completion, typedAhead: 0, versionChanged: true };
  }

  // The user kept typing on the same line: the new text before the cursor is the old text plus
  // the first characters of the suggestion, and nothing after the cursor changed.
  if (now.line === snapshot.line && now.character > snapshot.character) {
    const typed = now.character - snapshot.character;
    const expected = (snapshot.prefixTail + completion.slice(0, typed)).slice(
      -PREFIX_WINDOW,
    );
    if (
      typed < completion.length &&
      expected === now.prefixTail &&
      now.suffixHead === snapshot.suffixHead
    ) {
      return {
        action: "show",
        completion: completion.slice(typed),
        typedAhead: typed,
        versionChanged: true,
      };
    }
    return { action: "discard", reason: "typed-text-differs-from-suggestion" };
  }

  return {
    action: "discard",
    reason: sameCursor ? "text-near-cursor-changed" : "cursor-moved",
  };
}
