import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";

import type { ILLM } from "../..";
import { localModelKey, unloadModelOnShutdown } from "../../llm/unloadModel";
import { getContinueGlobalPath } from "../../util/paths";

/**
 * Releases the autocomplete model's memory when the extension shuts down.
 *
 * The model is loaded by the llama.cpp router the first time a completion reaches it and stays
 * loaded until the router evicts it, so closing the editor releases nothing by itself. This
 * class remembers which models this window actually used (`use`), and on `shutdown`:
 *   1. refuses new requests and aborts the running ones,
 *   2. drops this window's lease on each model it used,
 *   3. unloads a model only when no other live window holds a lease on it, it is loaded, and no
 *      slot of it is still generating (see unloadModelOnShutdown). The server keeps running.
 *
 * A lease is a small file in ~/.continue/autocomplete-leases named `<model hash>.<pid>.lease`.
 * A lease whose process no longer exists is stale and ignored (and removed), so a crashed
 * window can neither keep a model loaded forever nor be counted as a user.
 */
const LEASE_DIR = "autocomplete-leases";
const SHUTDOWN_BUDGET_MS = 4000;

function leaseDir(): string {
  return path.join(getContinueGlobalPath(), LEASE_DIR);
}

function keyHash(key: string): string {
  return createHash("sha1").update(key).digest("hex").slice(0, 16);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM"; // exists, but belongs to another user
  }
}

export class AutocompleteModelLifecycle {
  private controller = new AbortController();
  private used = new Map<string, { llm: ILLM; lease: Promise<void> }>();
  private stopping?: Promise<void>;

  /** Called by shutdown to cancel work that is not tied to a request signal. */
  constructor(private readonly onShutdown?: () => void) {}

  get isShutdown(): boolean {
    return this.controller.signal.aborted;
  }

  /**
   * Record that this window is about to send a request to `llm`. The first call per model takes
   * the lease (in the background: it never delays the request).
   */
  use(llm: ILLM): void {
    if (this.isShutdown) return;
    const key = localModelKey(llm);
    if (!key || this.used.has(key)) return;
    this.used.set(key, {
      llm,
      lease: this.writeLease(key).catch(() => undefined),
    });
  }

  private async writeLease(key: string): Promise<void> {
    const dir = leaseDir();
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(
      path.join(dir, `${keyHash(key)}.${process.pid}.lease`),
      JSON.stringify({ pid: process.pid, since: Date.now() }),
    );
  }

  /** Removes this window's lease and reports whether another live window still holds one. */
  private async releaseAndCheckOthers(key: string): Promise<boolean> {
    const dir = leaseDir();
    const prefix = `${keyHash(key)}.`;
    let names: string[] = [];
    try {
      names = await fs.promises.readdir(dir);
    } catch {
      return false;
    }
    let others = false;
    for (const name of names) {
      const m = /^([0-9a-f]+)\.(\d+)\.lease$/.exec(name);
      if (!m) continue;
      const pid = Number(m[2]);
      const mine = pid === process.pid;
      const alive = mine ? false : isAlive(pid);
      if (!alive) {
        // our own lease, or one left by a window that no longer exists
        await fs.promises.unlink(path.join(dir, name)).catch(() => undefined);
      } else if (name.startsWith(prefix)) {
        others = true;
      }
    }
    return others;
  }

  /** Idempotent and bounded: resolves within the budget whatever the server does. */
  shutdown(budgetMs = SHUTDOWN_BUDGET_MS): Promise<void> {
    if (!this.stopping) {
      const deadline = Date.now() + budgetMs;
      this.controller.abort();
      try {
        this.onShutdown?.();
      } catch {
        // cancelling must never stop the unload
      }
      this.stopping = this.releaseAll(deadline);
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, budgetMs);
    });
    return Promise.race([this.stopping, timeout]).finally(() =>
      clearTimeout(timer),
    );
  }

  private async releaseAll(deadline: number): Promise<void> {
    for (const [key, { llm, lease }] of this.used) {
      try {
        await lease; // a lease still being written must exist before it is removed
        if (await this.releaseAndCheckOthers(key)) continue;
        const result = await unloadModelOnShutdown(llm, deadline);
        console.debug(
          `[autocomplete] shutdown unload of ${llm.model}: ${result}`,
        );
      } catch (e) {
        console.debug(
          "[autocomplete] shutdown unload failed",
          (e as Error)?.message,
        );
      }
    }
  }
}
