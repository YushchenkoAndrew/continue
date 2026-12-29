import { Permission } from "./types";

const HOST = /^(\*|(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*(:\d{1,5})?)$/i;
const PROGRAM = /^[\w.+-]+$/;
const ENV_NAME = /^[A-Za-z_]\w*$/;
const TOOL_NAME = /^[a-z_]\w*$/i;

/** The lists a script can give, and what an entry has to look like. */
const LISTS = {
  network: { of: "host names", ok: HOST },
  run: { of: "program names without a path", ok: PROGRAM },
  env: { of: "variable names", ok: ENV_NAME },
  tools: { of: "built-in tool names", ok: TOOL_NAME },
} as const;

/** `permissions` of a definition as a sorted list, or what is wrong with it. */
export function parsePermissions(raw: unknown): {
  permissions: Permission[];
  problems: string[];
} {
  const permissions = new Set<Permission>();
  const problems: string[] = [];
  if (raw === undefined || raw === null) return { permissions: [], problems };
  if (typeof raw !== "object" || Array.isArray(raw))
    return {
      permissions: [],
      problems: [
        "permissions must be an object, for example { read: true, network: ['api.example.com'] }",
      ],
    };
  for (const [key, value] of Object.entries(raw)) {
    if (key === "read" || key === "write") {
      if (typeof value !== "boolean")
        problems.push(`permissions.${key} must be true or false`);
      else if (value) permissions.add(key);
      continue;
    }
    const list = LISTS[key as keyof typeof LISTS];
    if (!list) {
      problems.push(
        `unknown permission "${key}"; known are read, write, ${Object.keys(LISTS).join(", ")}`,
      );
      continue;
    }
    if (!Array.isArray(value)) {
      problems.push(`permissions.${key} must be a list of ${list.of}`);
      continue;
    }
    for (const entry of value) {
      if (typeof entry !== "string" || !list.ok.test(entry))
        problems.push(
          `permissions.${key}: ${JSON.stringify(entry)} is not one of ${list.of}`,
        );
      else
        permissions.add(
          `${key === "tools" ? "tool" : key}:${key === "network" ? entry.toLowerCase() : entry}`,
        );
    }
  }
  return { permissions: [...permissions].sort(), problems };
}

export function missingPermissions(
  wanted: Permission[],
  granted: Permission[],
): Permission[] {
  const have = new Set(granted);
  return wanted.filter((p) => !have.has(p));
}

/** What approving it means. */
export function describePermission(p: Permission): string {
  const at = p.indexOf(":");
  const kind = at < 0 ? p : p.slice(0, at);
  const what = p.slice(at + 1);
  switch (kind) {
    case "read":
      return "Read files of the workspace (not credential files)";
    case "write":
      return "Create and change files of the workspace, without showing a diff first";
    case "network":
      return what === "*"
        ? "Send requests to any server"
        : `Send requests to ${what}`;
    case "run":
      return `Run the program "${what}" with any arguments. A program is not restricted by the sandbox`;
    case "env":
      return `Read the environment variable ${what}`;
    case "tool":
      return `Use the built-in tool ${what}`;
    default:
      return p;
  }
}

/** Tools that only look at things run without asking each time, like the built-in ones. */
export function isReadOnly(permissions: Permission[]): boolean {
  return permissions.every((p) => p === "read" || p.startsWith("tool:"));
}

export function hostAllowed(url: URL, granted: Permission[]): boolean {
  return granted.some((p) => {
    if (!p.startsWith("network:")) return false;
    const host = p.slice("network:".length);
    if (host === "*") return true;
    if (host.startsWith("*.")) return url.hostname.endsWith(host.slice(1));
    return host.includes(":") ? url.host === host : url.hostname === host;
  });
}
