import { type ChildProcess, execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";

/** Parent of every process, by id; empty where the system does not tell. */
function parents(): Map<number, number> {
  const out = new Map<number, number>();
  if (process.platform === "linux") {
    for (const name of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        // `1234 (a name) with) S 1 …`: the name can contain anything, so count from its end
        const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
        out.set(
          Number(name),
          Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]),
        );
      } catch {
        // ended in the meantime
      }
    }
    return out;
  }
  const list = execFileSync("ps", ["-A", "-o", "pid=,ppid="], {
    encoding: "utf8",
    timeout: 2000,
    maxBuffer: 10_000_000,
  });
  for (const m of list.matchAll(/^\s*(\d+)\s+(\d+)\s*$/gm))
    out.set(Number(m[1]), Number(m[2]));
  return out;
}

/** What `pid` has started and what that has started, as far as it is still connected to it. */
export function descendantsOf(pid: number, of = parents()): number[] {
  const found = new Set([pid]);
  for (let before = 0; before !== found.size;) {
    before = found.size;
    for (const [child, parent] of of) if (found.has(parent)) found.add(child);
  }
  found.delete(pid);
  return [...found];
}

/** What was started and has not ended: it must not outlive the extension host. */
const unfinished = new Set<() => void>();
process.once("exit", () => unfinished.forEach((kill) => kill()));

/** Ends it when the window is closed or reloaded. Call the result when it has ended by itself. */
export function endsWithExtension(kill: () => void): () => void {
  unfinished.add(kill);
  return () => unfinished.delete(kill);
}

const GRACE_MS = 5000;

/**
 * Asks a process and everything below it to end, and ends what is still there after five seconds.
 * The process should be the leader of a group (`detached`), see `killTree`. Returns how many it asked.
 */
export function endTree(child: ChildProcess): number {
  const { pid } = child;
  const ended = () => child.exitCode !== null || child.signalCode !== null;
  if (pid === undefined || process.platform === "win32") {
    if (pid !== undefined) return killTree(pid);
    child.kill("SIGTERM");
    setTimeout(() => {
      if (!ended()) child.kill("SIGKILL");
    }, GRACE_MS);
    return 1;
  }
  let below: number[] = [];
  try {
    below = descendantsOf(pid);
  } catch {
    // the group is what is left to go by
  }
  const send = (signal: NodeJS.Signals, to: number[]) => {
    for (const target of to)
      try {
        process.kill(target, signal);
      } catch {
        // gone already
      }
  };
  send("SIGTERM", [-pid, ...below]);
  const began = startedAt(below);
  setTimeout(() => {
    // an id can belong to another process by now
    const same = below.filter((p) => startedAt([p]).get(p) === began.get(p));
    // all gone: then the number of the group may be somebody else's, too
    if (!ended() || same.length > 0) send("SIGKILL", [-pid, ...same]);
    if (!ended()) killTree(pid);
  }, GRACE_MS).unref();
  return below.length + 1;
}

/** When each process began, as the system tells it: with the id it names one process for good. */
function startedAt(pids: number[]): Map<number, string> {
  const out = new Map<number, string>();
  for (const pid of pids) {
    try {
      if (process.platform === "linux") {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        out.set(pid, stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
      } else
        out.set(
          pid,
          execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
            encoding: "utf8",
            timeout: 2000,
          }).trim(),
        );
    } catch {
      // gone
    }
  }
  return out;
}

/**
 * Ends a process that was started as the leader of a group, and everything below it, also what has
 * left the group. Processes are found by their parents, never by name. A daemon that cut itself off
 * from its parent (watchman, a build server) belongs to nobody any more and is left alone.
 *
 * Synchronous, because it also has to work while the extension host ends. Returns how many it ended.
 */
export function killTree(pid: number): number {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"]);
    return 1; // at least
  }
  let below: number[] = [];
  try {
    below = descendantsOf(pid); // before anything ends: then their parent is another one
  } catch {
    // the group is what is left to go by
  }
  let group = 0;
  let single = 0;
  for (const target of [-pid, pid, ...below])
    try {
      process.kill(target, "SIGKILL");
      if (target < 0) group = 1;
      else single++;
    } catch {
      // gone already
    }
  return Math.max(group, single);
}
