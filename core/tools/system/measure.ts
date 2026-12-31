/**
 * Memory, processor, disks, graphics and processes, as they are now. Read from the system itself where
 * it offers that (/proc and /sys on Linux), else from the program that every installation has.
 * Only looks: nothing here ends, starts or changes anything.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { ask, wait } from "./run";

const GB = 1024 ** 3;
export const amount = (bytes: number) =>
  bytes >= GB
    ? `${(bytes / GB).toFixed(1)} GB`
    : `${Math.round(bytes / 1024 ** 2)} MB`;
const read = (f: string) => {
  try {
    return fs.readFileSync(f, "utf8");
  } catch {
    return undefined;
  }
};
const numberIn = (f: string) => {
  const t = read(f)?.trim();
  return t && /^\d+$/.test(t) ? Number(t) : undefined;
};
const percent = (a: number, b: number) => `${Math.round((100 * a) / b)}%`;

/** How long something had to wait for it, which says more than how full it is. Linux only. */
export function pressure(text: string | undefined): string | undefined {
  const m = /some avg10=([\d.]+) avg60=([\d.]+)/.exec(text ?? "");
  return m
    ? `tasks waited ${m[1]}% of the last 10 s and ${m[2]}% of the last minute`
    : undefined;
}

export function memInfo(text: string) {
  const kb = (k: string) =>
    Number(new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(text)?.[1] ?? NaN) * 1024;
  return {
    total: kb("MemTotal"),
    available: kb("MemAvailable"),
    swap: kb("SwapTotal"),
    swapFree: kb("SwapFree"),
  };
}

export async function memory(platform = process.platform): Promise<string[]> {
  if (platform === "linux") {
    const m = memInfo(read("/proc/meminfo") ?? "");
    if (m.total > 0) {
      const p = pressure(read("/proc/pressure/memory"));
      return [
        `Memory: ${amount(m.total - m.available)} of ${amount(m.total)} in use (${percent(m.total - m.available, m.total)}), ${amount(m.available)} can still be used`,
        m.swap > 0
          ? `Swap: ${amount(m.swap - m.swapFree)} of ${amount(m.swap)} in use`
          : "Swap: none",
        ...(p ? [`Pressure: ${p}`] : []),
      ];
    }
  }
  const [total, free] = [os.totalmem(), os.freemem()];
  const out = [
    `Memory: ${amount(total - free)} of ${amount(total)} in use (${percent(total - free, total)})`,
  ];
  if (platform === "darwin") {
    out[0] +=
      "; macOS counts files it keeps in memory as used, so this looks fuller than it is";
    const level = await ask("sysctl", [
      "-n",
      "kern.memorystatus_vm_pressure_level",
    ]);
    if (!level.problem)
      out.push(
        `Pressure: ${{ "1": "normal", "2": "warning", "4": "critical" }[level.out.trim()] ?? "not known"}`,
      );
    const swap = await ask("sysctl", ["-n", "vm.swapusage"]);
    if (!swap.problem)
      out.push(`Swap: ${swap.out.trim().replace(/\s+/g, " ")}`);
  }
  return out;
}

export async function processor(ms = 500): Promise<string[]> {
  const sum = () =>
    os.cpus().map((c) => ({
      idle: c.times.idle,
      all: Object.values(c.times).reduce((a, b) => a + b, 0),
    }));
  const a = sum();
  await wait(ms);
  const b = sum();
  const used = b.map((x, i) =>
    x.all > a[i].all ? 1 - (x.idle - a[i].idle) / (x.all - a[i].all) : 0,
  );
  const mean = used.reduce((n, u) => n + u, 0) / Math.max(1, used.length);
  const load = os.loadavg();
  const p = pressure(read("/proc/pressure/cpu"));
  return [
    `Processor: ${Math.round(mean * 100)}% in use over ${ms} ms, ${used.filter((u) => u > 0.9).length} of ${used.length} threads busy (${os.cpus()[0]?.model.trim() ?? "model not known"})`,
    // Windows has none and says 0
    ...(process.platform === "win32"
      ? []
      : [
          `Load: ${load.map((l) => l.toFixed(1)).join(", ")} over 1, 5 and 15 minutes; ${used.length} is full use`,
        ]),
    ...(p ? [`Pressure: ${p}`] : []),
  ];
}

/** Of the folders that matter for work: each file system once. */
export function disks(folders: { name: string; dir: string }[]): string[] {
  const seen = new Map<string, { names: string[]; line: string }>();
  for (const { name, dir } of folders) {
    try {
      // since Node 18.15; the types that the extension is checked with are older
      const s = (fs as any).statfsSync(dir) as Record<
        "type" | "bsize" | "blocks" | "bavail" | "files" | "ffree",
        number
      >;
      const [all, free] = [s.blocks * s.bsize, s.bavail * s.bsize];
      if (all === 0) continue;
      const id = `${all} ${s.type} ${s.files}`;
      const inodes =
        s.files > 0 && s.ffree / s.files < 0.05
          ? `; only ${percent(s.ffree, s.files)} of the entries for files are free`
          : "";
      const is = seen.get(id);
      if (is) is.names.push(name);
      else
        seen.set(id, {
          names: [name],
          line: `${amount(free)} free of ${amount(all)} (${percent(all - free, all)} in use)${inodes}`,
        });
    } catch {
      // a folder that is not there
    }
  }
  const p = pressure(read("/proc/pressure/io"));
  return [
    ...[...seen.values()].map(
      (d) => `Disk of ${d.names.join(", ")}: ${d.line}`,
    ),
    ...(p ? [`Pressure on disks: ${p}`] : []),
  ];
}

export async function graphics(platform = process.platform): Promise<string[]> {
  const out: string[] = [];
  const nvidia = await ask("nvidia-smi", [
    "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,driver_version",
    "--format=csv,noheader,nounits",
  ]);
  if (!nvidia.problem) out.push(...nvidiaLines(nvidia.out));
  if (platform === "linux")
    for (const card of cards()) {
      const at = path.join("/sys/class/drm", card, "device");
      const [busy, used, total] = [
        numberIn(path.join(at, "gpu_busy_percent")),
        numberIn(path.join(at, "mem_info_vram_used")),
        numberIn(path.join(at, "mem_info_vram_total")),
      ];
      const [shared, sharedAll] = [
        numberIn(path.join(at, "mem_info_gtt_used")),
        numberIn(path.join(at, "mem_info_gtt_total")),
      ];
      if (busy === undefined && total === undefined) continue;
      out.push(
        `GPU ${card} (${read(path.join(at, "product_name"))?.trim() || vendor(read(path.join(at, "vendor")))}): ${busy !== undefined ? `${busy}% in use` : "use not known"}${total ? `, ${amount(used ?? 0)} of ${amount(total)} of its memory` : ""}${sharedAll ? `, ${amount(shared ?? 0)} of ${amount(sharedAll)} shared memory` : ""}`,
      );
    }
  if (platform === "darwin" && out.length === 0) {
    const r = await ask("system_profiler", ["SPDisplaysDataType"], 15_000);
    const names = [...r.out.matchAll(/Chipset Model: (.+)/g)].map((m) => m[1]);
    if (names.length > 0)
      out.push(
        `GPU ${names.join(", ")}: how much it is used cannot be read here without administrator rights`,
      );
  }
  if (platform === "win32" && out.length === 0) {
    const r = await ask(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name }",
      ],
      10_000,
    );
    if (!r.problem && r.out.trim())
      out.push(
        `GPU ${r.out.trim().split(/\r?\n/).join(", ")}: how much it is used is not known without the program of its maker`,
      );
  }
  return out.length > 0
    ? out
    : [
        "GPU: none was found that can be measured here (nvidia-smi is not there, and the system offers no numbers).",
      ];
}
const cards = () => {
  try {
    return fs.readdirSync("/sys/class/drm").filter((d) => /^card\d+$/.test(d));
  } catch {
    return [];
  }
};
const vendor = (id: string | undefined) =>
  ({ "0x1002": "AMD", "0x8086": "Intel", "0x10de": "NVIDIA" })[
    id?.trim() ?? ""
  ] ?? "maker not known";
export const nvidiaLines = (text: string) =>
  text
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [name, use, used, total, temp, driver] = l
        .split(",")
        .map((x) => x.trim());
      const mb = (s: string) =>
        /^\d+$/.test(s) ? amount(Number(s) * 1024 ** 2) : "?";
      return `GPU ${name}: ${use}% in use, ${mb(used)} of ${mb(total)} of its memory, ${temp} °C, driver ${driver}`;
    });

// ------------------------------------------------------------------ processes

export interface Process {
  pid: number;
  parent: number;
  name: string;
  /** Share of one thread, now. Missing where the system only says memory. */
  cpu?: number;
  bytes: number;
  /** Seconds since its start. */
  age?: number;
}

/** Names only: what stands behind a program can have a password in it. */
export async function processes(
  platform = process.platform,
  ms = 500,
): Promise<{ list: Process[]; note?: string }> {
  if (platform === "linux" && fs.existsSync("/proc/self/stat")) {
    const a = snapshot();
    const began = Date.now();
    await wait(ms);
    const b = snapshot();
    const seconds = (Date.now() - began) / 1000;
    const up = Number(read("/proc/uptime")?.split(" ")[0] ?? NaN);
    return {
      list: [...b.values()].map((p) => ({
        pid: p.pid,
        parent: p.parent,
        name: p.name,
        bytes: p.pages * 4096,
        ...(a.has(p.pid) && {
          cpu: (100 * (p.ticks - a.get(p.pid)!.ticks)) / TICKS / seconds,
        }),
        ...(up > 0 && { age: Math.max(0, up - p.start / TICKS) }),
      })),
    };
  }
  if (platform === "win32") {
    const r = await ask("tasklist", ["/fo", "csv", "/nh"], 15_000);
    return {
      list: tasks(r.out),
      note: "Windows says only the memory of each here, not the processor.",
    };
  }
  const r = await ask("ps", ["-axo", "pid=,ppid=,pcpu=,rss=,etime=,comm="]);
  return { list: psLines(r.out) };
}
const TICKS = 100;
function snapshot() {
  const out = new Map<
    number,
    {
      pid: number;
      parent: number;
      name: string;
      ticks: number;
      pages: number;
      start: number;
    }
  >();
  for (const d of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    const p = statLine(read(`/proc/${d}/stat`) ?? "");
    if (p) out.set(p.pid, p);
  }
  return out;
}
export function statLine(text: string) {
  // the name can have spaces and brackets in it
  const m = /^(\d+) \((.*)\) (.+)$/s.exec(text.trim());
  if (!m) return undefined;
  const f = m[3].split(" ");
  return {
    pid: Number(m[1]),
    name: m[2],
    parent: Number(f[1]),
    ticks: Number(f[11]) + Number(f[12]),
    start: Number(f[19]),
    pages: Number(f[21]),
  };
}
export const psLines = (text: string): Process[] =>
  text.split("\n").flatMap((l) => {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+([\d:-]+)\s+(.+)$/.exec(
      l,
    );
    if (!m) return [];
    const [days, rest] = m[5].includes("-") ? m[5].split("-") : ["0", m[5]];
    const age =
      Number(days) * 86400 +
      rest.split(":").reduce((n, x) => n * 60 + Number(x), 0);
    return [
      {
        pid: Number(m[1]),
        parent: Number(m[2]),
        cpu: Number(m[3]),
        bytes: Number(m[4]) * 1024,
        age,
        name: path.basename(m[6].trim()),
      },
    ];
  });
export const tasks = (text: string): Process[] =>
  text.split(/\r?\n/).flatMap((l) => {
    const c = [...l.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
    return c.length >= 5
      ? [
          {
            pid: Number(c[1]),
            parent: 0,
            name: c[0],
            bytes: Number(c[4].replace(/\D/g, "")) * 1024,
          },
        ]
      : [];
  });

const since = (s: number) =>
  s < 90
    ? `${Math.round(s)} s`
    : s < 5400
      ? `${Math.round(s / 60)} min`
      : s < 172800
        ? `${Math.round(s / 3600)} h`
        : `${Math.round(s / 86400)} days`;

export function processLines(
  list: Process[],
  name: string | undefined,
  note?: string,
): string[] {
  const line = (p: Process) =>
    `  ${p.name} (${p.pid}): ${p.cpu !== undefined ? `${p.cpu.toFixed(0)}% of a thread, ` : ""}${amount(p.bytes)}${p.age !== undefined ? `, for ${since(p.age)}` : ""}`;
  // several of one program are one thing for whoever looks at it
  const by = new Map<string, Process[]>();
  for (const p of list) by.set(p.name, [...(by.get(p.name) ?? []), p]);
  if (name) {
    const found = list
      .filter(
        (p) =>
          p.name.toLowerCase().includes(name.toLowerCase()) ||
          String(p.pid) === name,
      )
      .sort((a, b) => (b.cpu ?? 0) - (a.cpu ?? 0) || b.bytes - a.bytes);
    return found.length === 0
      ? [`No process has "${name}" in its name.`]
      : [
          `Processes with "${name}" in the name: ${found.length}`,
          ...found.slice(0, 15).map(line),
          ...(found.length > 15 ? [`  and ${found.length - 15} more`] : []),
        ];
  }
  const groups = [...by].map(([n, l]) => ({
    n,
    count: l.length,
    cpu: l.reduce((s, p) => s + (p.cpu ?? 0), 0),
    bytes: l.reduce((s, p) => s + p.bytes, 0),
  }));
  const row = (g: (typeof groups)[number]) =>
    `  ${g.n}${g.count > 1 ? ` × ${g.count}` : ""}: ${list.some((p) => p.cpu !== undefined) ? `${g.cpu.toFixed(0)}% of a thread, ` : ""}${amount(g.bytes)}`;
  const busy = groups
    .filter((g) => g.cpu >= 1)
    .sort((a, b) => b.cpu - a.cpu)
    .slice(0, 8);
  return [
    `${list.length} processes`,
    ...(busy.length > 0
      ? ["Most of the processor now:", ...busy.map(row)]
      : []),
    "Most memory (what programs share is counted for each of them):",
    ...groups
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 8)
      .map(row),
    ...(note ? [note] : []),
  ];
}
