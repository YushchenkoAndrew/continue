import { coreStats } from "../../util/coreStats";
import type { IDE } from "../..";
import { hashText, withoutBom } from "../../util/textHash";
import { getFullLanguageName } from "../../util/treeSitter";
import { getUriFileExtension } from "../../util/uri";
import { extractWithLanguageServer } from "./lspProvider";
import { reconcile } from "./reconcile";
import { extractWithTreeSitter } from "./treeSitterProvider";
import { ProviderReport, SymbolIndex } from "./types";

/**
 * One place that answers "what does this file declare?" for every symbol tool.
 *
 * Snapshot
 *   A snapshot is the exact text a tool read, identified by hash (core/util/textHash). Both
 *   providers work on that text: the syntax tree parses it; the language server's answer is
 *   accepted only if the editor reports the same hash for the document it computed the symbols
 *   for (and the same document version before and after). So an unsaved edit, an encoding
 *   difference or an edit racing the request can never put one text's ranges on another.
 *
 * Cache
 *   Entries are keyed by file URI AND snapshot hash. A lookup can only ever return data computed
 *   from identical text; a slow computation for older text finishes into its own entry and cannot
 *   replace or be mistaken for the newer one. Entries are not "invalidated" by edits because they
 *   cannot match new text; they age out of a small LRU (renames and deletions included).
 *   - Syntax-tree results never expire (a pure function of the text); only successes are kept, so
 *     a grammar that failed to load is retried.
 *   - Language-server results are time-limited: they also depend on the server, which may restart
 *     or finish loading. A success is reused for LSP_TTL_MS; a failure for LSP_FAILURE_TTL_MS, so a
 *     file with no provider does not cost a request per tool call.
 *   - The reconciled index is rebuilt only when one of its inputs was refreshed.
 *   Parse trees are freed inside the provider; the cache holds plain symbol data.
 *
 * Concurrency
 *   Simultaneous requests for the same snapshot share one extraction per provider.
 */

const MAX_ENTRIES = 60;
const LSP_TTL_MS = 2 * 60 * 1000;
const LSP_FAILURE_TTL_MS = 15 * 1000;

interface LspRecord {
  index?: SymbolIndex;
  reason?: string;
  failed?: boolean;
  at: number;
}
interface AstRecord {
  index?: SymbolIndex;
  reason?: string;
  failed?: boolean;
}
interface Entry {
  uri: string;
  lsp?: LspRecord;
  ast?: AstRecord;
  merged?: { index: SymbolIndex; lsp?: LspRecord; ast?: AstRecord };
}

export interface IndexedFile {
  uri: string;
  /** The snapshot the index describes (byte-order mark removed). */
  content: string;
  lines: string[];
  /** The reconciled index: what every tool should use. */
  index: SymbolIndex;
}

function languageOf(uri: string): string {
  return getFullLanguageName(uri) ?? (getUriFileExtension(uri) || "unknown");
}

export class SymbolIndexService {
  private entries = new Map<string, Entry>(); // insertion order = recency
  private byUri = new Map<string, Set<string>>();
  private inflight = new Map<string, Promise<unknown>>();

  /** Forget everything held for a file (it also happens implicitly: new text never matches). */
  invalidate(uri: string): void {
    for (const key of this.byUri.get(uri) ?? []) this.entries.delete(key);
    this.byUri.delete(uri);
  }

  clear(): void {
    this.entries.clear();
    this.byUri.clear();
  }

  private entryFor(uri: string, hash: string): Entry {
    const key = `${uri}\n${hash}`;
    let e = this.entries.get(key);
    if (!e) {
      e = { uri };
      const keys = this.byUri.get(uri) ?? new Set<string>();
      keys.add(key);
      this.byUri.set(uri, keys);
    } else {
      this.entries.delete(key); // re-insert: most recently used
    }
    this.entries.set(key, e);
    while (this.entries.size > MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      const victim = this.entries.get(oldest);
      this.entries.delete(oldest);
      if (victim) {
        const keys = this.byUri.get(victim.uri);
        keys?.delete(oldest);
        if (keys && keys.size === 0) this.byUri.delete(victim.uri);
      }
    }
    return e;
  }

  private once<T>(key: string, run: () => Promise<T>): Promise<T> {
    const running = this.inflight.get(key) as Promise<T> | undefined;
    if (running) return running;
    const p = run().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private async lspRecord(
    ide: IDE,
    entry: Entry,
    uri: string,
    text: string,
    hash: string,
  ): Promise<LspRecord> {
    const now = Date.now();
    const cached = entry.lsp;
    if (
      cached &&
      now - cached.at < (cached.index ? LSP_TTL_MS : LSP_FAILURE_TTL_MS)
    )
      return cached;
    const fresh = await this.once(
      `lsp\n${uri}\n${hash}`,
      async (): Promise<LspRecord> => {
        const outcome = await extractWithLanguageServer(
          ide,
          uri,
          languageOf(uri),
          text,
        );
        if (!outcome.ok)
          return {
            reason: outcome.reason,
            failed: outcome.failed,
            at: Date.now(),
          };
        // A provider that answers with nothing for a file that has text is not ready (or does not
        // model this language): that is "no answer", not "the file declares nothing".
        if (outcome.index.roots.length === 0 && text.trim().length > 0) {
          return {
            reason:
              "the language server returned no symbols for a non-empty file (not ready, or it does not model this language)",
            at: Date.now(),
          };
        }
        return { index: outcome.index, at: Date.now() };
      },
    );
    entry.lsp = fresh;
    return fresh;
  }

  private async astRecord(
    entry: Entry,
    uri: string,
    text: string,
    hash: string,
  ): Promise<AstRecord> {
    coreStats.cache("symbols of a file", !!entry.ast?.index);
    if (entry.ast?.index) return entry.ast;
    const fresh = await this.once(
      `ast\n${uri}\n${hash}`,
      async (): Promise<AstRecord> => {
        const outcome = await extractWithTreeSitter(uri, text);
        return outcome.ok
          ? { index: outcome.index }
          : { reason: outcome.reason, failed: outcome.failed };
      },
    );
    if (fresh.index) entry.ast = fresh;
    return fresh;
  }

  async load(ide: IDE, uri: string, content?: string): Promise<IndexedFile> {
    const text = withoutBom(content ?? (await ide.readFile(uri)));
    const hash = hashText(text);
    const lines = text.split(/\r?\n/);
    const entry = this.entryFor(uri, hash);

    // Both providers always see this snapshot; each is cached, so this costs a request or a
    // parse only the first time a snapshot is seen (or when the language server's answer ages out).
    const [lsp, ast] = await Promise.all([
      this.lspRecord(ide, entry, uri, text, hash),
      this.astRecord(entry, uri, text, hash),
    ]);

    const m = entry.merged;
    if (m && m.lsp === lsp && m.ast === (ast.index ? ast : undefined)) {
      return { uri, content: text, lines, index: m.index };
    }

    const providers: { lsp: ProviderReport; ast: ProviderReport } = {
      lsp: lsp.index
        ? {
            state: "used",
            status: lsp.index.status,
            symbols: lsp.index.all.length,
          }
        : { state: "unavailable", reason: lsp.reason, failed: lsp.failed },
      ast: ast.index
        ? {
            state: "used",
            status: ast.index.status,
            symbols: ast.index.all.length,
          }
        : { state: "unavailable", reason: ast.reason, failed: ast.failed },
    };
    const index = reconcile(
      uri,
      languageOf(uri),
      lines.length,
      lsp.index,
      ast.index,
      providers,
    );
    entry.merged = { index, lsp, ast: ast.index ? ast : undefined };
    return { uri, content: text, lines, index };
  }
}

/** Shared by every symbol tool in the process. */
export const symbolIndex = new SymbolIndexService();
