/**
 * Per-file locks for the short critical section of a transaction (check, apply, verify).
 *
 * All locks of one call are requested at once, so two transactions that share some files cannot
 * wait for each other. Files that are not shared are never delayed, and nothing here blocks
 * typing: the editor knows nothing about these locks.
 */
const tails = new Map<string, Promise<void>>();

export async function withFileLocks<T>(
  uris: string[],
  run: () => Promise<T>,
): Promise<T> {
  const keys = [...new Set(uris)];
  let release!: () => void;
  const mine = new Promise<void>((resolve) => (release = resolve));
  const earlier = keys.map((key) => tails.get(key));
  for (const key of keys) tails.set(key, mine);
  try {
    await Promise.all(earlier);
    return await run();
  } finally {
    release();
    for (const key of keys) {
      if (tails.get(key) === mine) tails.delete(key);
    }
  }
}
