/** Puts the hits of the semantic search in the order in which the whole ranking sees their files. */
import type { Ranking } from "./rank";

const K = 10;
/** Of one file; ten pieces of it say less than pieces of several. */
const PER_FILE = 3;

/** `pathOf` gives the path relative to its workspace folder. Nothing is added, pieces may drop out. */
export function fuseHits<T>(
  hits: T[],
  pathOf: (hit: T) => string,
  ranking: Ranking,
): { hits: T[]; dropped: number } {
  const place = new Map<string, number>();
  [...ranking.files, ...ranking.tests]
    .sort((a, b) => b.score - a.score)
    .forEach((f, i) => place.set(f.path, i));
  const taken = new Map<string, number>();
  const kept = hits.filter((h) => {
    const n = (taken.get(pathOf(h)) ?? 0) + 1;
    taken.set(pathOf(h), n);
    return n <= PER_FILE;
  });
  const scored = kept.map((h, i) => {
    const at = place.get(pathOf(h));
    return {
      h,
      i,
      s: 1 / (K + i) + (at === undefined ? 0 : 1 / (K + at)),
    };
  });
  scored.sort((a, b) => b.s - a.s || a.i - b.i);
  return { hits: scored.map((x) => x.h), dropped: hits.length - kept.length };
}
