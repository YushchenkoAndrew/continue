import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { IDE } from "..";
import FileSystemIde from "../util/filesystem";

/** With the files of a folder as the project index reads them. */
export function projectIde(dir: string) {
  const { ide, secrets } = testIde(dir);
  const files = new FileSystemIde(pathToFileURL(dir).toString());
  Object.assign(files, {
    readSecrets: ide.readSecrets,
    writeSecrets: ide.writeSecrets,
  });
  return { ide: files as unknown as IDE, secrets };
}

/** An editor with one folder and a place for secrets, for tests. */
export function testIde(dir: string) {
  const secrets: Record<string, string> = {};
  const at = (u: string) => (u.startsWith("file:") ? fileURLToPath(u) : u);
  const ide = {
    getWorkspaceDirs: async () => [pathToFileURL(dir).toString()],
    fileExists: async (u: string) => fs.existsSync(at(u)),
    readFile: async (u: string) => fs.readFileSync(at(u), "utf8"),
    writeFile: async (u: string, text: string) => {
      fs.mkdirSync(path.dirname(at(u)), { recursive: true });
      fs.writeFileSync(at(u), text);
    },
    readSecrets: async (keys: string[]) =>
      Object.fromEntries(
        keys.filter((k) => k in secrets).map((k) => [k, secrets[k]]),
      ),
    writeSecrets: async (s: Record<string, string>) => {
      Object.assign(secrets, s);
    },
  } as unknown as IDE;
  return { ide, secrets };
}
