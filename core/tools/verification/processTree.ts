import { execFileSync, spawnSync } from "node:child_process";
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

/**
 * Ends a process that was started as the leader of a group, and everything below it, also what has
 * left the group. Processes are found by their parents, never by name. A daemon that cut itself off
 * from its parent (watchman, a build server) belongs to nobody any more and is left alone.
 *
 * Synchronous, because it also has to work while the extension host ends.
 */
export function killTree(pid: number): void {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"]);
    return;
  }
  let below: number[] = [];
  try {
    below = descendantsOf(pid); // before anything ends: then their parent is another one
  } catch {
    // the group is what is left to go by
  }
  for (const target of [-pid, pid, ...below])
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // gone already
    }
}
