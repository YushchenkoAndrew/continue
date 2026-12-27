import { createHash } from "node:crypto";

import { Mutex } from "async-mutex";
import { open } from "sqlite";
import sqlite3 from "sqlite3";
import {
  DatabaseConnection,
  truncateSqliteLikePattern,
} from "../../indexing/refreshIndex.js";
import { getTabAutocompleteCacheSqlitePath } from "../../util/paths.js";

interface CacheEntry {
  value: string;
  /** Last use (LRU order is kept by the Map; this is what is persisted). */
  timestamp: number;
  createdAt: number;
  scope: string;
  /**
   * The (truncated) prefix this completion was generated for, as length and hash: the text
   * before the cursor is source code and is kept neither in memory nor on disk.
   */
  length: number;
  hash: string;
  /** Other files whose content was in the prompt; saving one of them drops the entry. */
  deps: string[];
  /** False when the text looks like it holds a credential: kept in memory only. */
  persist: boolean;
}

export interface CacheSettings {
  /** Keep entries across restarts (default true). */
  persist?: boolean;
  /** How long an entry may be used after it was generated (default 30). */
  retentionMinutes?: number;
}

const KEY_VERSION = "v2";

const hashOf = (text: string) =>
  createHash("sha256").update(text).digest("base64url").slice(0, 22);

const SECRET =
  /-----BEGIN [A-Z ]*PRIVATE KEY|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{30,}|\bsk-[A-Za-z0-9_-]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{10,}\.|(?:password|passwd|secret|api[_-]?key|access[_-]?key|token)["']?\s*[:=]\s*["'][^"'\s]{8,}/i;

/** A rough test for credentials; used to keep them out of the persisted cache. */
export function looksLikeSecret(text: string): boolean {
  return SECRET.test(text);
}

export interface CacheStats {
  entries: number;
  hits: number;
  misses: number;
  expired: number;
  evicted: number;
  /** Rough memory held by keys and values (UTF-16: two bytes per character). */
  approxBytes: number;
}

/**
 * Bounded LRU cache for autocomplete results, optionally persisted to SQLite.
 *
 * Stored per entry: the scope (model, language, settings and a hash of the code after the
 * cursor), the length and a hash of the code before the cursor, the completion text itself, the
 * time, and the URIs of the files used as context. The completion is the only source text, in
 * plain form; `AutocompleteLruCache.clear()` removes everything.
 *
 * - An entry belongs to a *scope* (model, language, multiline mode, prompt format, the code after
 *   the cursor) and holds the completion generated for one prefix. A request is answered from it
 *   when the scope is identical and its prefix is the entry's prefix followed by the first
 *   characters of the completion (the user typed ahead). Backspacing to an earlier position of
 *   the same line finds the older entry again, because entries are not consumed by use.
 * - Lookup only looks at the entries of the request's scope (a handful), not at every entry.
 * - Entries expire after `ttlMs` (default 30 minutes) from creation, so a suggestion generated
 *   from context that has since changed elsewhere does not live on; expired entries are also
 *   dropped when loading the persisted file.
 * - The least recently used entry is evicted beyond `capacity`.
 */
export class AutocompleteLruCache {
  private static capacity = 1000;
  private static flushInterval = 30000;
  static ttlMs = 30 * 60 * 1000;
  private static instancePromise?: Promise<AutocompleteLruCache>;
  private mutex = new Mutex();
  /** Insertion order is LRU order: the first entry is the least recently used. */
  private cache: Map<string, CacheEntry> = new Map();
  private byScope: Map<string, Set<string>> = new Map();
  private counters = { hits: 0, misses: 0, expired: 0, evicted: 0 };
  private dirty: Set<string> = new Set();
  private flushTimer?: NodeJS.Timeout;
  private persist = true;

  constructor(private db: DatabaseConnection) {}

  /**
   * Singleton accessor that initializes the cache with SQLite persistence.
   * Creates the database table if it doesn't exist and loads existing entries.
   */
  static async get(): Promise<AutocompleteLruCache> {
    if (!AutocompleteLruCache.instancePromise) {
      AutocompleteLruCache.instancePromise = (async () => {
        const db = await open({
          filename: getTabAutocompleteCacheSqlitePath(),
          driver: sqlite3.Database,
        });
        await db.exec("PRAGMA busy_timeout = 3000;");
        // deleted rows are overwritten, so clearing the cache really removes the text
        await db.exec("PRAGMA secure_delete = ON;");
        await db.run(`
          CREATE TABLE IF NOT EXISTS cache (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            timestamp INTEGER NOT NULL,
            deps TEXT
          )
        `);
        const columns = await db.all("PRAGMA table_info(cache)");
        if (!columns.some((c: { name: string }) => c.name === "deps")) {
          await db.run("ALTER TABLE cache ADD COLUMN deps TEXT");
        }

        const instance = new AutocompleteLruCache(db);
        await instance.loadFromDb();
        instance.startFlushTimer();
        return instance;
      })();
    }
    return AutocompleteLruCache.instancePromise;
  }

  /** Loads the persisted entries that have not expired; expired ones are deleted at the next flush. */
  private async loadFromDb() {
    const rows = await this.db.all("SELECT * FROM cache");
    const now = Date.now();
    for (const row of rows) {
      const [version, scope, length, hash] = String(row.key).split("\u0000");
      // Earlier versions stored the source before the cursor in the key: those rows go too.
      if (
        version !== KEY_VERSION ||
        hash === undefined ||
        now - row.timestamp > AutocompleteLruCache.ttlMs
      ) {
        this.dirty.add(row.key); // not in `cache` -> deleted from the file on flush
        continue;
      }
      this.insert(row.key, {
        value: row.value,
        timestamp: row.timestamp,
        createdAt: row.timestamp,
        scope,
        length: Number(length),
        hash,
        deps: row.deps ? String(row.deps).split("\n") : [],
        persist: true,
      });
    }
  }

  /** Applies the user's settings; turning persistence off also empties the file. */
  configure(settings: CacheSettings) {
    const minutes = settings.retentionMinutes;
    AutocompleteLruCache.ttlMs =
      typeof minutes === "number" && minutes > 0
        ? minutes * 60 * 1000
        : 30 * 60 * 1000;
    const persist = settings.persist !== false;
    if (persist === this.persist) return;
    this.persist = persist;
    for (const key of this.cache.keys()) this.dirty.add(key);
    void this.flush()
      .then(() => (persist ? undefined : this.db.run("DELETE FROM cache")))
      .catch((e) =>
        console.warn(`Failed to apply cache settings: ${e.message}`),
      );
  }

  /** Drops the entries that were generated with this file as context. */
  async invalidateForFile(uri: string): Promise<number> {
    const release = await this.mutex.acquire();
    try {
      let removed = 0;
      for (const [key, entry] of [...this.cache]) {
        if (!entry.deps.includes(uri)) continue;
        this.remove(key);
        this.dirty.add(key);
        removed++;
      }
      return removed;
    } finally {
      release();
    }
  }

  private insert(key: string, entry: CacheEntry) {
    this.cache.delete(key); // re-insert: becomes the most recently used
    this.cache.set(key, entry);
    let keys = this.byScope.get(entry.scope);
    if (!keys) {
      keys = new Set();
      this.byScope.set(entry.scope, keys);
    }
    keys.add(key);
  }

  private remove(key: string) {
    const entry = this.cache.get(key);
    if (!entry) return;
    this.cache.delete(key);
    const keys = this.byScope.get(entry.scope);
    keys?.delete(key);
    if (keys?.size === 0) this.byScope.delete(entry.scope);
  }

  /** Starts periodic flush timer to persist dirty entries to database. */
  private startFlushTimer() {
    this.flushTimer = setInterval(() => {
      this.flush().catch((e) => console.error("Error flushing cache:", e));
    }, AutocompleteLruCache.flushInterval);
  }

  /**
   * The cached completion for what has been typed, or undefined.
   *
   * Among the entries of `scope` whose prefix is the beginning of `prefix`, the longest one whose
   * completion starts with the characters typed since is used, and the rest of its completion
   * is returned. Returns undefined when the typed text diverged from the completion or when it
   * has been typed completely.
   *
   * @param prefix - The text before the cursor
   * @param scope - Entries only match when stored with the same scope
   */
  async get(prefix: string, scope = ""): Promise<string | undefined> {
    const query = truncateSqliteLikePattern(prefix);
    const keys = this.byScope.get(scope);
    const now = Date.now();
    let best: { key: string; entry: CacheEntry } | undefined;
    const hashes = new Map<number, string>();
    const hashUpTo = (length: number) => {
      let hash = hashes.get(length);
      if (hash === undefined) {
        hashes.set(length, (hash = hashOf(query.slice(0, length))));
      }
      return hash;
    };

    if (keys) {
      for (const key of [...keys]) {
        const entry = this.cache.get(key)!;
        if (now - entry.createdAt > AutocompleteLruCache.ttlMs) {
          this.remove(key);
          this.dirty.add(key);
          this.counters.expired++;
          continue;
        }
        if (
          entry.length <= query.length &&
          (!best || entry.length > best.entry.length) &&
          entry.value.startsWith(query.slice(entry.length)) &&
          hashUpTo(entry.length) === entry.hash
        ) {
          best = { key, entry };
        }
      }
    }

    const rest = best
      ? best.entry.value.slice(query.length - best.entry.length)
      : "";
    if (!best || rest === "") {
      this.counters.misses++;
      return undefined;
    }
    best.entry.timestamp = now;
    this.insert(best.key, best.entry); // most recently used
    this.dirty.add(best.key);
    this.counters.hits++;
    return rest;
  }

  /** Hit rate, size and memory, for the diagnostics. */
  stats(): CacheStats {
    let chars = 0;
    for (const [key, entry] of this.cache) {
      chars += key.length + entry.value.length + entry.deps.join("").length;
    }
    return {
      entries: this.cache.size,
      ...this.counters,
      approxBytes: chars * 2,
    };
  }

  /** Forget everything (for example after the model or the template changed). */
  async clear() {
    const release = await this.mutex.acquire();
    try {
      for (const key of this.cache.keys()) this.dirty.add(key);
      this.cache.clear();
      this.byScope.clear();
    } finally {
      release();
    }
  }

  /**
   * Stores a prefix-to-completion mapping in the cache.
   *
   * Only the tail of a very long prefix is considered. Beyond capacity the least recently used
   * entry is evicted.
   *
   * @param prefix - The text before the cursor (hashed, not stored)
   * @param completion - The completion value to cache
   * @param scope - See get(); an entry is only found again with the same scope
   * @param deps - Files whose content was part of the prompt
   */
  async put(
    prefix: string,
    completion: string,
    scope = "",
    deps: string[] = [],
  ) {
    if (completion === "") return;
    const release = await this.mutex.acquire();
    const tail = truncateSqliteLikePattern(prefix);
    const hash = hashOf(tail);
    const key = [KEY_VERSION, scope, tail.length, hash].join("\u0000");
    const currentLine = tail.slice(tail.lastIndexOf("\n") + 1);

    try {
      const now = Date.now();
      this.insert(key, {
        value: completion,
        timestamp: now,
        createdAt: now,
        scope,
        length: tail.length,
        hash,
        deps,
        persist: !looksLikeSecret(currentLine + completion),
      });
      this.dirty.add(key);

      while (this.cache.size > AutocompleteLruCache.capacity) {
        const oldest = this.cache.keys().next().value as string;
        this.remove(oldest);
        this.dirty.add(oldest);
        this.counters.evicted++;
      }
    } finally {
      release();
    }
  }

  /**
   * Persists all dirty entries to SQLite in a single transaction.
   *
   * Performs upserts for existing cache entries and deletes for evicted entries.
   * Skips if no changes pending. Rolls back transaction on error.
   */
  async flush() {
    if (this.dirty.size === 0) return;

    const release = await this.mutex.acquire();
    const dirtyKeys = Array.from(this.dirty);
    this.dirty.clear();

    try {
      await this.db.run("BEGIN TRANSACTION");

      for (const key of dirtyKeys) {
        const entry = this.cache.get(key);

        if (entry?.persist && this.persist) {
          const deps = entry.deps.join("\n");
          // Upsert
          await this.db.run(
            `INSERT INTO cache (key, value, timestamp, deps) VALUES (?, ?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = ?, timestamp = ?, deps = ?`,
            key,
            entry.value,
            entry.timestamp,
            deps,
            entry.value,
            entry.timestamp,
            deps,
          );
        } else {
          // Delete
          await this.db.run("DELETE FROM cache WHERE key = ?", key);
        }
      }

      await this.db.run("COMMIT");
    } catch (error) {
      await this.db.run("ROLLBACK");
      console.error("Error flushing cache:", error);
    } finally {
      release();
    }
  }

  /**
   * Gracefully shuts down the cache.
   * Stops the flush timer, persists pending changes, and closes database connection.
   */
  async close() {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
    }
    await this.flush();
    await this.db.close();
    AutocompleteLruCache.instancePromise = undefined;
  }
}
export default AutocompleteLruCache;
