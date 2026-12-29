/** For tests: the sandbox is built like for a release, once per test file that needs it. */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { SANDBOX_FILE, setSandboxPath } from "./sandbox/sandbox";

export function buildSandboxForTests(core: string, outDir: string) {
  // in a process of its own: esbuild does not run in a simulated browser
  execFileSync(process.execPath, [
    path.join(core, "scripts/buildToolSandbox.cjs"),
    outDir,
  ]);
  setSandboxPath(path.join(outDir, SANDBOX_FILE));
}

/** An editor with one folder on disk. */
export function diskIde(root: string): any {
  const file = (uri: string) => new URL(uri).pathname;
  return {
    getWorkspaceDirs: async () => [pathToFileURL(root).toString()],
    fileExists: async (u: string) => fs.existsSync(file(u)),
    readFile: async (u: string) => fs.readFileSync(file(u), "utf8"),
    writeFile: async (u: string, text: string) => {
      fs.mkdirSync(path.dirname(file(u)), { recursive: true });
      fs.writeFileSync(file(u), text);
    },
    saveFile: async () => {},
    getCurrentFile: async () => undefined,
    listDir: async (u: string) =>
      fs
        .readdirSync(file(u), { withFileTypes: true })
        .map((e) => [e.name, e.isDirectory() ? 2 : 1]),
    getFileStats: async () => ({}),
  };
}
