/** Starts one of the fixed programs that say how this computer is doing. No shell, no text of a model but checked names. */
import { execFile } from "node:child_process";

import { endWithCall } from "../running";

export interface Ran {
  out: string;
  /** Not there, or it failed. */
  problem?: "missing" | "failed" | "too slow";
}
export function ask(cmd: string, args: string[], ms = 6000): Promise<Ran> {
  return new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      {
        timeout: ms,
        maxBuffer: 2_000_000,
        windowsHide: true,
        env: { ...process.env, LC_ALL: "C", LANG: "C" },
      },
      (e: any, out, err) => {
        over();
        const text = String(out || "");
        if (!e) return resolve({ out: text || String(err) });
        resolve({
          out: text || String(err),
          problem:
            e.code === "ENOENT" ? "missing" : e.killed ? "too slow" : "failed",
        });
      },
    );
    const over = endWithCall(() => child.kill());
  });
}
export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
