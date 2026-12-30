/**
 * What the context object of a custom tool can do, on the extension's side. Every method checks the
 * permissions that were approved for the script; the sandbox itself has no other way out.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { ContextItem, Tool, ToolExtras } from "../..";
import { throwIfFileIsSecurityConcern } from "../../indexing/ignore";
import { walkDirAsync } from "../../indexing/walkDir";
import { writeAsAi } from "../implementations/aiWrite";
import { readText, refuseUnreadableText } from "../implementations/readText";
import { CLIENT_TOOLS_IMPLS } from "../builtIn";
import { noteFacts } from "../callFacts";
import { realOf } from "../policies/realPath";
import { checkArgs } from "../toolArgs";
import { killTree } from "../verification/processTree";
import { hostAllowed } from "./permissions";
import { HostCall } from "./sandbox/sandbox";
import { Permission } from "./types";

const MAX_FILE_BYTES = 1_000_000;
const MAX_LIST = 5000;
const MAX_WRITES = 50;
const MAX_CALLS = 2000;
const MAX_BODY = 1_000_000;
const MAX_OUTPUT = 200_000;
const MAX_REDIRECTS = 5;
/** How long the output of a program that has ended is waited for. */
const LEFT_OPEN_MS = 1000;

/** Places a script may not write to: they decide what runs, itself included. */
const PROTECTED = /(^|\/)(\.git|\.continue)(\/|$)/i;

export interface HostOptions {
  toolName: string;
  granted: Permission[];
  extras: ToolExtras;
  /** Told about every file that was written. */
  onWrite?: (relative: string) => void;
  callBuiltIn: (
    tool: Tool,
    args: Record<string, unknown>,
    extras: ToolExtras,
  ) => Promise<ContextItem[]>;
}

const notSecret = (...names: string[]) =>
  names.forEach((n) => throwIfFileIsSecurityConcern(n));

const str = (v: unknown, what: string): string => {
  if (typeof v !== "string" || v === "")
    throw new Error(`${what} must be a non-empty string`);
  return v;
};

export function createHost(options: HostOptions): HostCall {
  const { granted, extras, toolName } = options;
  let calls = 0;
  let writes = 0;

  function need(permission: Permission, how: string) {
    if (!granted.includes(permission))
      throw new Error(
        `not allowed: the script has no permission for this. Add ${how} to its permissions; the user is then asked to approve it.`,
      );
  }

  const inWorkspace = (p: unknown) =>
    resolveInWorkspace(extras, str(p, "path"));

  const methods: Record<
    string,
    (args: unknown[], signal: AbortSignal) => Promise<unknown>
  > = {
    async readFile([p, range]) {
      need("read", "read: true");
      const { uri, relative, real } = await inWorkspace(p);
      notSecret(relative, real);
      if (!(await extras.ide.fileExists(uri)))
        throw new Error(`${relative} does not exist`);
      const text = await textOf(extras, uri, relative);
      const { startLine, endLine } = (range ?? {}) as Record<string, number>;
      return startLine || endLine
        ? text
            .split("\n")
            .slice(Math.max(1, startLine ?? 1) - 1, endLine)
            .join("\n")
        : text;
    },
    async fileExists([p]) {
      need("read", "read: true");
      return extras.ide.fileExists((await inWorkspace(p)).uri);
    },
    async listFiles([raw]) {
      need("read", "read: true");
      const o = (raw ?? {}) as {
        directory?: string;
        extensions?: string[];
        limit?: number;
      };
      const { uri, relative } = await inWorkspace(o.directory || ".");
      const wanted = o.extensions?.map((e) =>
        `.${String(e).replace(/^\*?\./, "")}`.toLowerCase(),
      );
      const limit = Math.min(Number(o.limit) || MAX_LIST, MAX_LIST);
      const files: string[] = [];
      for await (const f of walkDirAsync(uri, extras.ide, {
        include: "files",
        returnRelativeUrisPaths: true,
        source: `custom tool ${toolName}`,
      })) {
        const file = decodeURIComponent(f);
        if (wanted && !wanted.includes(path.posix.extname(file).toLowerCase()))
          continue;
        files.push(relative === "." ? file : `${relative}/${file}`);
        if (files.length >= limit) break;
      }
      return files.sort();
    },
    async writeFile([p, content], signal) {
      need("write", "write: true");
      if (typeof content !== "string")
        throw new Error("content must be a string");
      if (Buffer.byteLength(content) > MAX_FILE_BYTES)
        throw new Error(`content is larger than ${MAX_FILE_BYTES} bytes`);
      if (++writes > MAX_WRITES)
        throw new Error(`more than ${MAX_WRITES} files written in one run`);
      const { uri, relative, real } = await inWorkspace(p);
      notSecret(relative, real);
      if (PROTECTED.test(relative) || PROTECTED.test(real))
        throw new Error(
          `${relative}: custom tools may not write to .git or .continue`,
        );
      let base: string | undefined;
      if (await extras.ide.fileExists(uri)) {
        await refuseUnreadableText(extras.ide, uri, relative);
        base = await textOf(extras, uri, relative);
      }
      if (signal.aborted) return; // stopped in the meantime: nobody waits for this any more
      // through the same transaction as every other AI write: checked, saved, in the task history
      await writeAsAi(extras, uri, content, {
        description: `${toolName}: ${base === undefined ? "create" : "change"} ${relative}`,
        base,
      });
      options.onWrite?.(relative);
    },
    async fetch([rawUrl, rawInit], signal) {
      const init = (rawInit ?? {}) as {
        method?: string;
        headers?: Record<string, string>;
        body?: unknown;
      };
      let url = new URL(str(rawUrl, "url"));
      let method = (init.method ?? "GET").toUpperCase();
      let body =
        init.body === undefined || typeof init.body === "string"
          ? init.body
          : JSON.stringify(init.body);
      let headers = init.headers ?? {};
      for (let hop = 0; ; hop++) {
        if (!/^https?:$/.test(url.protocol))
          throw new Error(`${url.protocol} addresses cannot be fetched`);
        if (!hostAllowed(url, granted))
          need(`network:${url.host}`, `network: ["${url.hostname}"]`);
        const res = await extras.fetch(url, {
          method,
          headers,
          body: method === "GET" || method === "HEAD" ? undefined : body,
          redirect: "manual",
          signal: signal as any,
        });
        const to = res.headers.get("location");
        if (res.status >= 300 && res.status < 400 && to) {
          if (hop >= MAX_REDIRECTS) throw new Error("too many redirects");
          const next = new URL(to, url);
          // credentials given for one server are not passed on to another
          if (next.host !== url.host)
            headers = Object.fromEntries(
              Object.entries(headers).filter(
                ([k]) => !/^(authorization|cookie|x-api-key)$/i.test(k),
              ),
            );
          if (res.status === 303 || (method === "POST" && res.status < 303)) {
            method = "GET";
            body = undefined;
          }
          url = next; // checked again above
          continue;
        }
        return {
          status: res.status,
          ok: res.ok,
          headers: Object.fromEntries(res.headers as any),
          ...(await readBody(res)),
        };
      }
    },
    async run([rawProgram, rawArgs], signal) {
      const program = str(rawProgram, "program");
      need(`run:${program}`, `run: ["${program}"]`);
      if (rawArgs !== undefined && !Array.isArray(rawArgs))
        throw new Error("arguments must be a list; there is no shell");
      const root = (await extras.ide.getWorkspaceDirs())[0];
      if (!root?.startsWith("file:"))
        throw new Error("programs can only run in a local workspace");
      if (signal.aborted) throw new Error("the tool was stopped");
      return runProgram(
        program,
        (rawArgs ?? []).map(String),
        fileURLToPath(root),
        signal,
        extras.toolCallId,
      );
    },
    async callTool([rawName, rawArgs]) {
      const name = str(rawName, "tool name");
      need(`tool:${name}`, `tools: ["${name}"]`);
      const tool = extras.config.tools.find((t) => t.function.name === name);
      // only what looks at things: no other custom tool, no edit, no terminal
      if (
        !tool ||
        tool.uri ||
        !tool.readonly ||
        (CLIENT_TOOLS_IMPLS as string[]).includes(name)
      )
        throw new Error(
          `${name} cannot be used from a custom tool; only built-in read-only tools can`,
        );
      const { args } = checkArgs(tool, rawArgs ?? {});
      const setting =
        extras.toolPolicies?.[name] ??
        tool.defaultToolPolicy ??
        "allowedWithPermission";
      const processed = tool.preprocessArgs
        ? await tool.preprocessArgs(args, { ide: extras.ide })
        : undefined;
      const policy =
        setting === "disabled"
          ? setting
          : (tool.evaluateToolCallPolicy?.(setting, args, processed) ??
            setting);
      if (policy !== "allowedWithoutPermission")
        throw new Error(
          policy === "disabled"
            ? `${name} is switched off`
            : `${name} needs the user's approval for this call, which a custom tool cannot ask for`,
        );
      const items = await options.callBuiltIn(tool, args, {
        ...extras,
        tool,
        onPartialOutput: undefined,
      });
      return items.map((i) => i.content).join("\n");
    },
    async sleep([ms], signal) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, Math.max(0, Number(ms) || 0));
        signal.addEventListener("abort", () => {
          clearTimeout(t);
          resolve();
        });
      });
    },
  };

  return async (method, args, signal) => {
    if (!Object.hasOwn(methods, method))
      throw new Error(`context.${method} does not exist`);
    if (++calls > MAX_CALLS)
      throw new Error(`more than ${MAX_CALLS} calls in one run`);
    return methods[method](args, signal);
  };
}

/** The editor's text, so unsaved changes count. What is not text, or too large, is an error. */
async function textOf(extras: ToolExtras, uri: string, relative: string) {
  const text = await readText(extras.ide, uri, relative);
  if (text.length > MAX_FILE_BYTES)
    throw new Error(`${relative} is larger than ${MAX_FILE_BYTES} bytes`);
  return text;
}

interface Place {
  uri: string;
  /** Relative to the workspace folder, with `/`. */
  relative: string;
  /** The same after following links: what the file really is. */
  real: string;
}

/** Where a path of a script points to; an error for everything outside the workspace. */
async function resolveInWorkspace(
  extras: ToolExtras,
  given: string,
): Promise<Place> {
  const roots = await extras.ide.getWorkspaceDirs();
  if (roots.length === 0) throw new Error("no folder is open");
  const plain = given.replace(/\\/g, "/");
  const places = roots.flatMap((root): (Place & { exists: boolean })[] => {
    if (!root.startsWith("file:")) {
      const relative = path.posix.normalize(plain);
      if (/^(\.\.|\/)/.test(relative)) return [];
      const uri = `${root.replace(/\/$/, "")}/${relative.split("/").map(encodeURIComponent).join("/")}`;
      return [{ uri, relative, real: relative, exists: false }];
    }
    const base = fileURLToPath(root);
    const file = path.resolve(base, plain);
    const realBase = fs.realpathSync(base);
    const realFile = realOf(file);
    if (!realFile || !isInside(base, file) || !isInside(realBase, realFile))
      return [];
    const from = (a: string, b: string) =>
      path.relative(a, b).split(path.sep).join("/") || ".";
    return [
      {
        uri: pathToFileURL(file).toString(),
        relative: from(base, file),
        real: from(realBase, realFile),
        exists: fs.existsSync(file),
      },
    ];
  });
  // with several folders open, the one that has the file
  const have = places.filter((x) => x.exists);
  if (new Set(have.map((x) => x.uri)).size > 1 && have[0].relative !== ".")
    throw new Error(
      `${given} is in several workspace folders; use its full path`,
    );
  const place = have[0] ?? places[0];
  if (!place)
    throw new Error(
      `${given} is outside the workspace, which custom tools cannot reach`,
    );
  return place;
}

const isInside = (dir: string, file: string) => {
  const r = path.relative(dir, file);
  return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
};

/** As much of an answer as a script may have; what a server sends beyond that is not waited for. */
async function readBody(
  res: any,
): Promise<{ body: string; truncated: boolean }> {
  if (!res.body) return { body: "", truncated: false };
  const decoder = new TextDecoder();
  let body = "";
  for await (const chunk of res.body) {
    body += decoder.decode(chunk, { stream: true });
    if (body.length > MAX_BODY)
      return { body: body.slice(0, MAX_BODY), truncated: true };
  }
  return { body: body + decoder.decode(), truncated: false };
}

/** Without a shell and without our environment; killed with everything it started. */
function runProgram(
  program: string,
  args: string[],
  cwd: string,
  signal: AbortSignal,
  callId: string | undefined,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const posix = process.platform !== "win32";
    const keep = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "SystemRoot"];
    const child = spawn(program, args, {
      cwd,
      env: Object.fromEntries(
        keep.flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])),
      ) as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached: posix, // a group of its own, to end it as a whole
      windowsHide: true,
    });
    const kill = () => {
      try {
        if (child.pid)
          noteFacts(callId, { processesEnded: killTree(child.pid) });
        else child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    };
    signal.addEventListener("abort", kill, { once: true });
    const out = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"] as const) {
      child[name].setEncoding("utf8");
      child[name].on("data", (d: string) => {
        if (out[name].length < MAX_OUTPUT)
          out[name] = (out[name] + d).slice(0, MAX_OUTPUT);
      });
    }
    child.on("error", (e) => {
      signal.removeEventListener("abort", kill);
      reject(
        (e as NodeJS.ErrnoException).code === "ENOENT"
          ? new Error(`the program "${program}" was not found`)
          : e,
      );
    });
    const done = () => {
      signal.removeEventListener("abort", kill);
      // what it has left running in its group ends with it
      if (posix && child.pid)
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          /* nothing left */
        }
      resolve({ exitCode: child.exitCode, ...out });
    };
    // something it has started may hold the output open for good
    child.on("exit", () => setTimeout(done, LEFT_OPEN_MS).unref());
    child.on("close", done);
  });
}
