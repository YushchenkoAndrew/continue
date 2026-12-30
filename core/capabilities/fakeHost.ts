/** What a tool gets in its tests in place of the real files, servers, programs and tools. */
import { hostAllowed } from "../tools/custom/permissions";
import type { HostCall } from "../tools/custom/sandbox/sandbox";
import type { Permission } from "../tools/custom/types";

export interface FakeCase {
  /** Path in the workspace and text. */
  files?: Record<string, string>;
  currentFile?: string;
  env?: Record<string, string>;
  /** Address and answer: a text, or { status, body }. */
  fetch?: Record<string, string | { status?: number; body?: unknown }>;
  /** Command line and what it prints: a text, or { exitCode, stdout, stderr }. */
  run?: Record<
    string,
    string | { exitCode?: number; stdout?: string; stderr?: string }
  >;
  /** Name of a built-in tool and the text it returns. */
  tools?: Record<string, string>;
}

/** A path as the workspace knows it; outside of it there is nothing, as in the real one. */
function inside(raw: unknown): string {
  if (typeof raw !== "string" || !raw) throw new Error("path must be a text");
  const parts: string[] = [];
  for (const p of raw.replace(/^\/workspace\/?/, "").split(/[\\/]/)) {
    if (p === "" || p === ".") continue;
    if (p === "..") {
      if (!parts.pop()) throw new Error(`${raw} is outside the workspace`);
    } else parts.push(p);
  }
  if (raw.startsWith("/") && !raw.startsWith("/workspace"))
    throw new Error(`${raw} is outside the workspace`);
  return parts.join("/");
}

export function fakeHost(
  c: FakeCase,
  granted: Permission[],
  written: Record<string, string>,
): HostCall {
  const files: Record<string, string> = { ...(c.files ?? {}) };
  const need = (p: Permission) => {
    if (!granted.includes(p))
      throw new Error(
        `not allowed: the script has no permission for this (${p})`,
      );
  };
  const missing = (what: string, key: string, known: object | undefined) =>
    new Error(
      `the test has no ${what} for "${key}"${known ? `; it has ${Object.keys(known).join(", ")}` : ""}`,
    );
  const methods: Record<string, (args: any[]) => unknown> = {
    readFile([p, range]) {
      need("read");
      const f = inside(p);
      if (!(f in files)) throw new Error(`${f} does not exist`);
      const { startLine, endLine } = range ?? {};
      return startLine || endLine
        ? files[f]
            .split("\n")
            .slice(Math.max(1, startLine ?? 1) - 1, endLine)
            .join("\n")
        : files[f];
    },
    fileExists([p]) {
      need("read");
      return inside(p) in files;
    },
    listFiles([o]) {
      need("read");
      const dir = inside(o?.directory || ".");
      const ext = (o?.extensions as string[] | undefined)?.map(
        (e) => `.${String(e).replace(/^\*?\./, "")}`,
      );
      return Object.keys(files)
        .filter((f) => !dir || f.startsWith(`${dir}/`))
        .filter((f) => !ext || ext.some((e) => f.endsWith(e)))
        .sort()
        .slice(0, Number(o?.limit) || 5000);
    },
    writeFile([p, text]) {
      need("write");
      if (typeof text !== "string") throw new Error("content must be a string");
      files[inside(p)] = text;
      written[inside(p)] = text;
    },
    fetch([url]) {
      const u = new URL(String(url));
      if (!hostAllowed(u, granted))
        throw new Error(`not allowed: network: ["${u.hostname}"]`);
      const a = c.fetch?.[String(url)];
      if (a === undefined) throw missing("answer", String(url), c.fetch);
      const o = typeof a === "string" ? { body: a } : a;
      const status = o.status ?? 200;
      return {
        status,
        ok: status < 300,
        headers: {},
        body:
          typeof o.body === "string" ? o.body : JSON.stringify(o.body ?? ""),
        truncated: false,
      };
    },
    run([program, args]) {
      need(`run:${program}`);
      const key = [program, ...(args ?? [])].join(" ");
      const a = c.run?.[key];
      if (a === undefined) throw missing("output", key, c.run);
      return {
        exitCode: 0,
        stdout: "",
        stderr: "",
        ...(typeof a === "string" ? { stdout: a } : a),
      };
    },
    callTool([name]) {
      need(`tool:${name}`);
      const a = c.tools?.[name];
      if (a === undefined) throw missing("result", String(name), c.tools);
      return a;
    },
    sleep: () => undefined,
  };
  let calls = 0;
  return async (method, args) => {
    if (!Object.hasOwn(methods, method))
      throw new Error(`context.${method} does not exist`);
    if (++calls > 2000) throw new Error("more than 2000 calls in one run");
    return methods[method](args);
  };
}
