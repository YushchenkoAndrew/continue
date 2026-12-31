/** Which programs are there and in which version, what the project wants, which ports are taken, and how a service is. */
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";

import { ask } from "./run";
import { satisfies } from "./versions";

/** The only programs that are started to say their version. */
export const RUNTIMES: Record<string, [cmd: string, ...args: string[]]> = {
  node: ["node", "--version"],
  npm: ["npm", "--version"],
  pnpm: ["pnpm", "--version"],
  yarn: ["yarn", "--version"],
  bun: ["bun", "--version"],
  deno: ["deno", "--version"],
  python: ["python3", "--version"],
  pip: ["pip", "--version"],
  uv: ["uv", "--version"],
  poetry: ["poetry", "--version"],
  go: ["go", "version"],
  rust: ["rustc", "--version"],
  cargo: ["cargo", "--version"],
  java: ["java", "-version"],
  maven: ["mvn", "--version"],
  gradle: ["gradle", "--version"],
  ruby: ["ruby", "--version"],
  php: ["php", "--version"],
  composer: ["composer", "--version"],
  dotnet: ["dotnet", "--version"],
  gcc: ["gcc", "--version"],
  clang: ["clang", "--version"],
  make: ["make", "--version"],
  cmake: ["cmake", "--version"],
  git: ["git", "--version"],
  docker: ["docker", "--version"],
  podman: ["podman", "--version"],
  kubectl: ["kubectl", "version", "--client"],
  nix: ["nix", "--version"],
  psql: ["psql", "--version"],
  sqlite3: ["sqlite3", "--version"],
};
const USUAL = [
  "node",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "deno",
  "python",
  "go",
  "rust",
  "java",
  "ruby",
  "php",
  "dotnet",
  "git",
  "docker",
];

export async function runtimes(
  names: string[] | undefined,
): Promise<{ known: Map<string, string | undefined>; lines: string[] }> {
  const wanted = (
    names?.length
      ? names.map((n) =>
          n
            .toLowerCase()
            .replace(/^python3$/, "python")
            .replace(/^rustc$/, "rust")
            .replace(/^mvn$/, "maven"),
        )
      : USUAL
  ).slice(0, 20);
  const known = new Map<string, string | undefined>();
  const lines: string[] = [];
  const got = await Promise.all(
    wanted.map(async (n) =>
      Object.hasOwn(RUNTIMES, n)
        ? await ask(RUNTIMES[n][0], RUNTIMES[n].slice(1), 10_000)
        : undefined,
    ),
  );
  const missing: string[] = [];
  wanted.forEach((n, i) => {
    const r = got[i];
    if (!r)
      return void lines.push(
        `${n}: not one that this can ask; there are ${Object.keys(RUNTIMES).join(", ")}`,
      );
    const first = r.out
      .split("\n")
      .map((l) => l.trim())
      .find((l) => /\d+\.\d+/.test(l));
    const version = first && /\d+(?:\.\d+)+/.exec(first)?.[0];
    known.set(n, r.problem === "missing" ? undefined : version);
    if (r.problem === "missing") missing.push(n);
    else
      lines.push(
        `${n}: ${version ?? `there, but it did not say its version (${r.problem ?? "no number in the answer"})`}`,
      );
  });
  if (missing.length > 0)
    lines.push(
      `Not found where the editor looks for programs: ${missing.join(", ")}`,
    );
  return { known, lines };
}

/** What the project says it needs: engines, .nvmrc, .tool-versions, go.mod, requires-python. */
export function wantedVersions(
  dir: string,
): { name: string; range: string; file: string }[] {
  const read = (f: string) => {
    try {
      return fs.readFileSync(path.join(dir, f), "utf8");
    } catch {
      return undefined;
    }
  };
  const out: { name: string; range: string; file: string }[] = [];
  try {
    const p = JSON.parse(read("package.json") ?? "{}");
    for (const [name, range] of Object.entries(p.engines ?? {}))
      if (typeof range === "string")
        out.push({ name, range, file: "package.json" });
    const m = /^(\w+)@(\d[\w.-]*)/.exec(p.packageManager ?? "");
    if (m) out.push({ name: m[1], range: m[2], file: "package.json" });
  } catch {
    // no JSON
  }
  for (const f of [".nvmrc", ".node-version"]) {
    const v = read(f)?.trim();
    if (v && /^v?\d/.test(v))
      out.push({ name: "node", range: v.replace(/^v/, ""), file: f });
  }
  const py = read(".python-version")?.trim();
  if (py && /^\d/.test(py))
    out.push({ name: "python", range: py, file: ".python-version" });
  for (const m of (read(".tool-versions") ?? "").matchAll(/^(\S+)\s+(\d\S*)/gm))
    out.push({
      name: { nodejs: "node", golang: "go" }[m[1]] ?? m[1],
      range: m[2],
      file: ".tool-versions",
    });
  const go = /^go\s+(\d[\d.]*)/m.exec(read("go.mod") ?? "");
  if (go) out.push({ name: "go", range: `>=${go[1]}`, file: "go.mod" });
  const rp = /requires-python\s*=\s*["']([^"']+)/.exec(
    read("pyproject.toml") ?? "",
  );
  if (rp)
    out.push({
      name: "python",
      range: rp[1].replace(/,/g, " "),
      file: "pyproject.toml",
    });
  const rust = /rust-version\s*=\s*["']([^"']+)/.exec(read("Cargo.toml") ?? "");
  if (rust)
    out.push({ name: "rust", range: `>=${rust[1]}`, file: "Cargo.toml" });
  return out;
}
/** Packages of package.json that are not there, or in another version than it asks for. */
export function installed(dir: string): string[] {
  let p: any;
  try {
    p = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  } catch {
    return [
      "There is no package.json here. Dependencies of other languages are not checked by this.",
    ];
  }
  const all = Object.entries<string>({
    ...p.optionalDependencies,
    ...p.devDependencies,
    ...p.dependencies,
  });
  if (all.length === 0) return ["package.json names no dependencies."];
  const find = (name: string) => {
    // up through the folders, as Node does
    for (let d = dir; ; d = path.dirname(d)) {
      try {
        return JSON.parse(
          fs.readFileSync(
            path.join(d, "node_modules", name, "package.json"),
            "utf8",
          ),
        ).version as string;
      } catch {
        if (path.dirname(d) === d) return undefined;
      }
    }
  };
  const missing: string[] = [];
  const other: string[] = [];
  for (const [name, range] of all) {
    const v = find(name);
    if (!v)
      missing.push(
        `${name}@${range}${p.optionalDependencies?.[name] ? " (optional)" : ""}`,
      );
    else if (satisfies(v, range) === false)
      other.push(`${name}: ${v} is installed, ${range} is asked for`);
  }
  const lock = [
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
  ].filter((f) => fs.existsSync(path.join(dir, f)));
  return [
    `${all.length} dependencies in package.json: ${all.length - missing.length} installed${missing.length + other.length === 0 ? ", all in a version that fits" : ""}`,
    ...(missing.length > 0
      ? [
          `Not installed: ${missing.slice(0, 30).join(", ")}${missing.length > 30 ? ` and ${missing.length - 30} more` : ""}`,
        ]
      : []),
    ...other.slice(0, 30).map((o) => `Another version: ${o}`),
    ...(lock.length > 1
      ? [`Several lock files, which can disagree: ${lock.join(", ")}`]
      : []),
  ];
}

// ------------------------------------------------------------------ ports

/** Whether something answers on this computer. */
export const answers = (port: number, ms = 800): Promise<boolean> =>
  new Promise((resolve) => {
    const s = net.connect({ port, host: "127.0.0.1" });
    const end = (v: boolean) => {
      s.destroy();
      resolve(v);
    };
    s.setTimeout(ms, () => end(false));
    s.once("connect", () => end(true));
    s.once("error", () => end(false));
  });

/** /proc/net/tcp: ports that somebody listens on, and whether from outside. */
export function listening(
  text: string,
): { port: number; open: boolean; inode: string }[] {
  return text
    .split("\n")
    .slice(1)
    .flatMap((l) => {
      const f = l.trim().split(/\s+/);
      if (f[3] !== "0A") return [];
      const [addr, port] = f[1].split(":");
      return [
        { port: parseInt(port, 16), open: /^0+$/.test(addr), inode: f[9] },
      ];
    });
}
export async function ports(wanted: number[]): Promise<string[]> {
  const out: string[] = [];
  let list: { port: number; open: boolean; by?: string }[] | undefined;
  if (process.platform === "linux") {
    const read = (f: string) => {
      try {
        return fs.readFileSync(f, "utf8");
      } catch {
        return "";
      }
    };
    const all = [
      ...listening(read("/proc/net/tcp")),
      ...listening(read("/proc/net/tcp6")),
    ];
    const owners = socketOwners(new Set(all.map((a) => a.inode)));
    list = all.map((a) => ({ ...a, by: owners.get(a.inode) }));
  } else if (process.platform === "darwin") {
    const r = await ask("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"]);
    list = [
      ...r.out.matchAll(/^(\S+)\s+(\d+)\s.*TCP\s+(\S+):(\d+)\s+\(LISTEN\)/gm),
    ].map((m) => ({
      port: Number(m[4]),
      open: m[3] === "*",
      by: `${m[1]} (${m[2]})`,
    }));
  } else {
    const r = await ask("netstat", ["-ano", "-p", "TCP"]);
    list = [
      ...r.out.matchAll(/TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)/g),
    ].map((m) => ({
      port: Number(m[2]),
      open: m[1] === "0.0.0.0",
      by: `process ${m[3]}`,
    }));
  }
  const by = new Map<number, { open: boolean; by?: string }>();
  for (const l of list)
    by.set(l.port, {
      open: by.get(l.port)?.open || l.open,
      by: by.get(l.port)?.by ?? l.by,
    });
  const line = (p: number, x: { open: boolean; by?: string }) =>
    `${p}: taken${x.by ? ` by ${x.by}` : ", by a program of another user or one that cannot be seen from here"}${x.open ? "" : ", for this computer only"}`;
  if (wanted.length > 0) {
    for (const p of wanted.slice(0, 20)) {
      const is = by.get(p);
      out.push(
        is
          ? line(p, is)
          : (await answers(p))
            ? `${p}: something answers, but it is not known what`
            : `${p}: free`,
      );
    }
    return out;
  }
  const all = [...by].sort((a, b) => a[0] - b[0]);
  return [
    `Ports that something listens on: ${all.length}`,
    ...all.slice(0, 50).map(([p, x]) => `  ${line(p, x)}`),
    ...(all.length > 50
      ? [`  and ${all.length - 50} more; ask for one with port`]
      : []),
  ];
}
function socketOwners(inodes: Set<string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const pid of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(pid) || out.size === inodes.size) continue;
    try {
      for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) {
        const m = /^socket:\[(\d+)\]$/.exec(
          fs.readlinkSync(`/proc/${pid}/fd/${fd}`),
        );
        if (m && inodes.has(m[1]) && !out.has(m[1]))
          out.set(
            m[1],
            `${fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim()} (${pid})`,
          );
      }
    } catch {
      // of another user, or over by now
    }
  }
  return out;
}

// ------------------------------------------------------------------ services

export const SERVICE = /^[A-Za-z0-9][\w.@-]{0,80}$/;
export async function service(name: string): Promise<string[]> {
  if (process.platform === "linux") {
    const out: string[] = [];
    for (const [where, extra] of [
      ["system", []],
      ["user", ["--user"]],
    ] as const) {
      const r = await ask("systemctl", [
        ...extra,
        "show",
        name,
        "--no-pager",
        "--property=LoadState,ActiveState,SubState,Result,NRestarts,ActiveEnterTimestamp,MemoryCurrent",
      ]);
      if (r.problem === "missing")
        return [
          "This system has no systemctl: how its services are is not known here.",
        ];
      const v = new Map(
        r.out
          .split("\n")
          .map((l) => [
            l.slice(0, l.indexOf("=")),
            l.slice(l.indexOf("=") + 1),
          ]),
      );
      if (r.problem && !v.get("LoadState")) continue;
      if (v.get("LoadState") === "loaded") {
        const bytes = Number(v.get("MemoryCurrent"));
        out.push(
          `${name} (${where} service): ${v.get("ActiveState")}, ${v.get("SubState")}${v.get("ActiveEnterTimestamp") ? ` since ${v.get("ActiveEnterTimestamp")}` : ""}${Number(v.get("NRestarts")) > 0 ? `, started again ${v.get("NRestarts")} times by itself` : ""}${v.get("Result") && v.get("Result") !== "success" ? `, last result: ${v.get("Result")}` : ""}${bytes > 0 && bytes < 1e15 ? `, ${Math.round(bytes / 1024 ** 2)} MB of memory` : ""}`,
        );
      }
    }
    return out.length > 0
      ? out
      : [`systemd knows no service ${name}, or it cannot be asked from here.`];
  }
  if (process.platform === "darwin") {
    const r = await ask("launchctl", ["list", name]);
    if (r.problem) return [`launchctl knows no service ${name} for this user.`];
    const pid = /"PID" = (\d+)/.exec(r.out)?.[1];
    return [
      `${name}: ${pid ? `running (${pid})` : "loaded, not running"}, last result ${/"LastExitStatus" = (\d+)/.exec(r.out)?.[1] ?? "not known"}`,
    ];
  }
  const r = await ask("sc", ["query", name]);
  return [
    r.problem
      ? `Windows knows no service ${name}.`
      : `${name}: ${/STATE\s*:\s*\d+\s+(\w+)/.exec(r.out)?.[1] ?? "state not known"}`,
  ];
}
export async function containers(): Promise<string[]> {
  const r = await ask("docker", [
    "ps",
    "--all",
    "--format",
    "{{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}",
  ]);
  if (r.problem)
    return [
      r.problem === "missing"
        ? "Docker is not there."
        : "Docker does not answer: it is not running, or this user may not use it.",
    ];
  const all = r.out.trim().split("\n").filter(Boolean);
  return all.length === 0
    ? ["Docker has no containers."]
    : [
        `Containers: ${all.length}`,
        ...all
          .slice(0, 30)
          .map((l) => `  ${l.split("\t").filter(Boolean).join(", ")}`),
      ];
}
