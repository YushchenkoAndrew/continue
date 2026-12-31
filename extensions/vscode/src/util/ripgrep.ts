import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import * as path from "node:path";

import { endWithCall } from "core/tools/running";

/** Text and file search over the workspace folders with ripgrep. Without VS Code, for the tests. */

export interface SearchFolder {
  /** On the disk. */
  dir: string;
}
interface Ran {
  output: string;
  /** What ripgrep said about files it could not read. */
  problems: string;
  cut: boolean;
}

/** More than this is not worth waiting for: the callers keep a tenth of it. */
const MAX_OUTPUT = 4_000_000;
const MAX_MS = 60_000;

/** The pattern itself is wrong. Said so that the search can be made another way. */
export class PatternError extends Error {}

function run(
  bin: string,
  cwd: string,
  args: string[],
  limitMs = MAX_MS,
): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let late = false;
    // a pattern can take very long, and nobody waits for a search that was stopped
    const timer = setTimeout(() => {
      late = true;
      p.kill();
    }, limitMs);
    const over = endWithCall(() => p.kill());
    // a character can be cut in two between two pieces
    const text = new StringDecoder("utf8");
    let output = "";
    let problems = "";
    let cut = false;
    p.stdout.on("data", (data: Buffer) => {
      if (cut) return;
      output += text.write(data);
      if (output.length > MAX_OUTPUT) {
        cut = true;
        output = output.slice(0, output.lastIndexOf("\n") + 1);
        p.kill();
      }
    });
    p.stderr.on("data", (data: Buffer) => {
      if (problems.length < 4000) problems += data.toString();
    });
    p.on("error", (e) => {
      clearTimeout(timer);
      over();
      reject(e);
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      over();
      if (late)
        return reject(
          new Error(
            `The search took more than ${limitMs / 1000} seconds and was ended. Use a simpler pattern.`,
          ),
        );
      if (cut || code === 0 || code === 1)
        return resolve({ output, problems, cut });
      // 2 is for anything: a wrong pattern, or one folder of many that cannot be read
      if (
        /regex parse error|error parsing glob|is not allowed in a regex|PCRE2: error|unrecognized (?:flag|escape)|compiled regex/i.test(
          problems,
        )
      )
        return reject(
          new PatternError(problems.replace(/^(?:rg|error): /gim, "").trim()),
        );
      if (output || /Permission denied|os error/i.test(problems))
        return resolve({ output, problems, cut });
      reject(
        new Error(problems.trim() || `The search ended with code ${code}.`),
      );
    });
  });
}

/** With several workspace folders, the name of the one a path is in stands in front of it. */
const prefixes = (folders: SearchFolder[]) =>
  folders.map((f) => (folders.length > 1 ? `${path.basename(f.dir)}/` : ""));

const unread = (problems: string) => {
  const n = problems.split("\n").filter((l) => l.trim()).length;
  return n
    ? `[${n} file${n === 1 ? "" : "s"} or folders could not be read]`
    : "";
};

export async function searchText(
  bin: string,
  folders: SearchFolder[],
  query: string,
  ignores: string,
  maxResults?: number,
  lineNumbers?: boolean,
): Promise<string> {
  const parts: string[] = [];
  const names = prefixes(folders);
  let problems = "";
  for (const [i, { dir }] of folders.entries()) {
    const ran = await run(bin, dir, [
      "-i", // Case-insensitive search
      "--no-config",
      "--color=never",
      "--engine=auto", // look-around, where the pattern has it
      ...(/\\n/.test(query) ? ["--multiline"] : []),
      "--ignore-file",
      ".continueignore",
      "--ignore-file",
      ".gitignore",
      "-C",
      "2", // Show 2 lines of context
      "--heading", // Only show filepath once per result
      // a minified file must not fill the result with one line
      ...(lineNumbers
        ? ["-n", "--max-columns", "400", "--max-columns-preview"]
        : []),
      "--glob",
      ignores,
      ...(maxResults ? ["-m", String(maxResults)] : []),
      "-e",
      query,
      ".",
    ]);
    problems += ran.problems;
    if (ran.output)
      parts.push(
        names[i]
          ? ran.output.replace(/^\.\/(?=\S)/gm, `./${names[i]}`)
          : ran.output,
      );
  }
  const note = unread(problems);
  if (!parts.length)
    return `No matches found. Build, secrets, etc. dirs and files are not included.${note ? ` ${note}` : ""}`;
  const all = `${note ? `${note}\n` : ""}${parts.join("\n")}`;
  if (!maxResults) return all;
  // Results are separated by either ./ or --; the first folder comes first
  const matches = Array.from(all.matchAll(/(\n--|\n\.\/)/g));
  return matches.length > maxResults
    ? all.substring(0, matches[maxResults].index)
    : all;
}

/** Files whose path fits a glob, relative to their workspace folder. None is an empty list. */
export async function listFiles(
  bin: string,
  folders: SearchFolder[],
  pattern: string,
  ignores: string,
  maxResults?: number,
): Promise<string[]> {
  const found: string[] = [];
  const names = prefixes(folders);
  for (const [i, { dir }] of folders.entries()) {
    const { output } = await run(bin, dir, [
      "--files",
      "--no-config",
      `--iglob=${pattern}`,
      "--ignore-file",
      ".continueignore",
      "--ignore-file",
      ".gitignore",
      "--glob",
      ignores,
    ]);
    for (const line of output.split(/\r?\n/))
      if (line) found.push(names[i] + line.replace(/\\/g, "/"));
    if (maxResults && found.length >= maxResults) break;
  }
  return maxResults ? found.slice(0, maxResults) : found;
}
