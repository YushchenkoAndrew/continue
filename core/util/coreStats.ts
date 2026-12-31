/**
 * How core itself does: how long its longer jobs take, how often something kept was good for another
 * use, how long a stopped call goes on. Numbers under fixed names only; nothing about what the work
 * was on. In memory, for the report in the settings (see diagnostics.ts).
 */
const KEPT = 200;

export type Job = "update of the index" | "database schematic";
export type Cache =
  | "project index"
  | "symbols of a file"
  | "routes and variables of a file"
  | "web pages"
  | "data files";

export interface CoreStats {
  minutes: number;
  /** In MB. */
  memory: { resident: number; heap: number; outside: number };
  jobs: Partial<Record<Job, { n: number; ms: number[] }>>;
  caches: Partial<Record<Cache, { hits: number; misses: number }>>;
  /** From Stop to the end of the call, in ms. */
  stops: number[];
}

const began = Date.now();
let jobs: CoreStats["jobs"] = {};
let caches: CoreStats["caches"] = {};
let stops: number[] = [];

const keep = (list: number[], n: number) => {
  list.push(Math.round(n * 10) / 10);
  if (list.length > KEPT) list.shift();
};

export const coreStats = {
  took(job: Job, ms: number) {
    const j = (jobs[job] ??= { n: 0, ms: [] });
    j.n++;
    keep(j.ms, ms);
  },
  cache(name: Cache, hit: boolean) {
    const c = (caches[name] ??= { hits: 0, misses: 0 });
    if (hit) c.hits++;
    else c.misses++;
  },
  stopped: (ms: number) => keep(stops, ms),
  snapshot(): CoreStats {
    const m = process.memoryUsage();
    const mb = (n: number) => Math.round(n / 1e6);
    return {
      minutes: Math.round((Date.now() - began) / 60_000),
      memory: {
        resident: mb(m.rss),
        heap: mb(m.heapUsed),
        outside: mb(m.external),
      },
      jobs: structuredClone(jobs),
      caches: structuredClone(caches),
      stops: [...stops],
    };
  },
  /** For tests. */
  reset() {
    jobs = {};
    caches = {};
    stops = [];
  },
};
