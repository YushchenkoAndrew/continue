import { Position, Range, RangeInFile, TabAutocompleteOptions } from "../..";
import { AutocompleteCodeSnippet } from "../snippets/types";
import type { CompletionTimings } from "./AutocompleteTimings";

export type RecentlyEditedRange = RangeInFile & {
  timestamp: number;
  lines: string[];
  symbols: Set<string>;
};

export interface AutocompleteInput {
  isUntitledFile: boolean;
  completionId: string;
  filepath: string;
  pos: Position;
  recentlyVisitedRanges: AutocompleteCodeSnippet[];
  recentlyEditedRanges: RecentlyEditedRange[];
  // Used for notebook files
  manuallyPassFileContents?: string;
  // Used for VS Code git commit input box
  manuallyPassPrefix?: string;
  selectedCompletionInfo?: {
    text: string;
    range: Range;
  };
  injectDetails?: string;
  /**
   * The cursor marks a gap that replaces code the user drafted (see "rewrite with
   * autocomplete"). Always multiline and never cut short by the speed timeout.
   */
  rewrite?: boolean;
  /** The user asked for a completion explicitly: no cache and no reuse of an earlier generation. */
  forced?: boolean;
  /** Date.now() when the editor asked for a completion (extension side), for the timings. */
  receivedAt?: number;
}

export interface AutocompleteOutcome extends TabAutocompleteOptions {
  accepted?: boolean;
  time: number;
  /** ms spent before inference started (parse + context gathering + prompt rendering) */
  contextTime?: number;
  prefix: string;
  suffix: string;
  prompt: string;
  completion: string;
  modelProvider: string;
  modelName: string;
  completionOptions: any;
  cacheHit: boolean;
  numLines: number;
  filepath: string;
  gitRepo?: string;
  completionId: string;
  uniqueId: string;
  timestamp: string;
  enabledStaticContextualization?: boolean;
  /** Stage timings (numbers only). */
  timings?: CompletionTimings;
}
