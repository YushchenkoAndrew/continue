import { RangeInFileWithContents } from "core";
import { getSymbolsForSnippet } from "core/autocomplete/context/ranking";
import { RecentlyEditedRange } from "core/autocomplete/util/types";
import * as vscode from "vscode";

import { VsCodeIdeUtils } from "../util/ideUtils";

interface TrackedRange {
  uri: vscode.Uri;
  /** whole lines; kept in step with later edits above it */
  startLine: number;
  endLine: number;
  timestamp: number;
}

interface VsCodeRecentlyEditedDocument {
  timestamp: number;
  uri: vscode.Uri;
}

/**
 * Remembers the few places the user edited last, so autocomplete can show them to the model.
 *
 * This was switched off upstream because the first version read the file from disk on every
 * keystroke. This version never touches the disk: a change event only records line numbers, and
 * the text of a range is taken from the already open document when a request asks for it (at
 * most `maxRecentlyEditedRanges` slices of in-memory text). Edits above a range shift it.
 */
export class RecentlyEditedTracker {
  private static staleTime = 1000 * 60 * 2;
  private static maxRecentlyEditedRanges = 3;
  private static maxRangeLines = 30;
  private ranges: TrackedRange[] = [];

  private recentlyEditedDocuments: VsCodeRecentlyEditedDocument[] = [];
  private static maxRecentlyEditedDocuments = 10;

  private disposables: vscode.Disposable[] = [];

  constructor(private ideUtils: VsCodeIdeUtils) {
    this.disposables.push(
      vscode.workspace.onDidChangeTextDocument((event) => this.onChange(event)),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        const key = doc.uri.toString();
        this.ranges = this.ranges.filter((r) => r.uri.toString() !== key);
      }),
    );
  }

  dispose() {
    this.disposables.forEach((d) => d.dispose());
    this.disposables = [];
  }

  private onChange(event: vscode.TextDocumentChangeEvent) {
    const uri = event.document.uri;
    if (uri.scheme !== "file" || event.contentChanges.length === 0) {
      return;
    }
    // Apply bottom-to-top so that the line numbers of earlier changes stay valid.
    const changes = [...event.contentChanges].sort(
      (a, b) => b.range.start.line - a.range.start.line,
    );
    for (const change of changes) {
      const added = change.text.split("\n").length - 1;
      const removed = change.range.end.line - change.range.start.line;
      this.shiftRangesBelow(uri, change.range.end.line, added - removed);
      this.insertRange({
        uri,
        startLine: change.range.start.line,
        endLine: change.range.start.line + added,
        timestamp: Date.now(),
      });
    }
    this.insertDocument(uri);
  }

  /** Lines were added or removed: ranges of the same file that lie below move with them. */
  private shiftRangesBelow(uri: vscode.Uri, afterLine: number, delta: number) {
    if (delta === 0) return;
    const key = uri.toString();
    for (const r of this.ranges) {
      if (r.uri.toString() === key && r.startLine > afterLine) {
        r.startLine = Math.max(0, r.startLine + delta);
        r.endLine = Math.max(r.startLine, r.endLine + delta);
      }
    }
  }

  private insertRange(edited: TrackedRange): void {
    const key = edited.uri.toString();
    for (const r of this.ranges) {
      // overlapping or touching: merge, bounded so one long edit session is not a whole file
      if (
        r.uri.toString() === key &&
        edited.startLine <= r.endLine + 1 &&
        edited.endLine >= r.startLine - 1
      ) {
        r.startLine = Math.min(r.startLine, edited.startLine);
        r.endLine = Math.max(r.endLine, edited.endLine);
        r.timestamp = edited.timestamp;
        if (r.endLine - r.startLine >= RecentlyEditedTracker.maxRangeLines) {
          r.startLine = Math.max(
            r.startLine,
            r.endLine - RecentlyEditedTracker.maxRangeLines + 1,
          );
        }
        this.ranges.sort((a, b) => b.timestamp - a.timestamp);
        return;
      }
    }
    this.ranges.unshift(edited);
    this.ranges = this.ranges.slice(
      0,
      RecentlyEditedTracker.maxRecentlyEditedRanges,
    );
  }

  private insertDocument(uri: vscode.Uri): void {
    const key = uri.toString();
    this.recentlyEditedDocuments = this.recentlyEditedDocuments.filter(
      (d) => d.uri.toString() !== key,
    );
    this.recentlyEditedDocuments.unshift({ uri, timestamp: Date.now() });
    this.recentlyEditedDocuments = this.recentlyEditedDocuments.slice(
      0,
      RecentlyEditedTracker.maxRecentlyEditedDocuments,
    );
  }

  /**
   * @param cursor the cursor of the request: a range of the same document that contains the
   *   cursor line is left out, the prompt already holds that text.
   */
  public async getRecentlyEditedRanges(cursor?: {
    uri: string;
    line: number;
  }): Promise<RecentlyEditedRange[]> {
    const now = Date.now();
    this.ranges = this.ranges.filter(
      (r) => r.timestamp > now - RecentlyEditedTracker.staleTime,
    );
    const result: RecentlyEditedRange[] = [];
    for (const r of this.ranges) {
      const uri = r.uri.toString();
      if (
        cursor &&
        cursor.uri === uri &&
        cursor.line >= r.startLine - 1 &&
        cursor.line <= r.endLine + 1
      ) {
        continue;
      }
      const doc = vscode.workspace.textDocuments.find(
        (d) => d.uri.toString() === uri,
      );
      if (!doc || doc.lineCount === 0) continue;
      const start = Math.min(r.startLine, doc.lineCount - 1);
      const end = Math.min(r.endLine, doc.lineCount - 1);
      const lines: string[] = [];
      for (let i = start; i <= end; i++) lines.push(doc.lineAt(i).text);
      if (lines.every((l) => l.trim() === "")) continue;
      result.push({
        filepath: uri,
        timestamp: r.timestamp,
        range: {
          start: { line: start, character: 0 },
          end: { line: end + 1, character: 0 },
        },
        lines,
        symbols: getSymbolsForSnippet(lines.join("\n")),
      });
    }
    return result;
  }

  public async getRecentlyEditedDocuments(): Promise<
    RangeInFileWithContents[]
  > {
    const results = await Promise.all(
      this.recentlyEditedDocuments.map(async (entry) => {
        try {
          const contents = await vscode.workspace.fs
            .readFile(entry.uri)
            .then((content) => content.toString());
          const lines = contents.split("\n");

          return {
            filepath: entry.uri.toString(),
            contents,
            range: {
              start: { line: 0, character: 0 },
              end: {
                line: lines.length - 1,
                character: lines[lines.length - 1].length,
              },
            },
          };
        } catch (e) {
          return null;
        }
      }),
    );

    return results.filter((result) => result !== null) as any;
  }
}
