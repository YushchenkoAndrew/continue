import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import { testIde } from "../../database/testIde";
import { systemInspectImpl } from "../implementations/systemInspect";
import {
  installed,
  listening,
  runtimes,
  SERVICE,
  wantedVersions,
} from "./environment";
import {
  memInfo,
  nvidiaLines,
  pressure,
  processLines,
  psLines,
  statLine,
  tasks,
} from "./measure";
import { satisfies } from "./versions";

it("versions and ranges", () => {
  const yes = [
    ["20.11.0", ">=18"],
    ["1.2.3", "^1.2.0"],
    ["1.2.9", "~1.2.3"],
    ["0.2.5", "^0.2.3"],
    ["3.0.1", "1 || 3.x"],
    ["5.0.0", "*"],
    ["v20.1.0", "20"],
    ["1.5.0", "1.2 - 1.6"],
    ["3.11.4", ">=3.10 <4"],
    ["1.22.3", ">=1.22"],
    ["2.0.0-rc.1", "^2.0.0"],
  ];
  const no = [
    ["16.0.0", ">=18"],
    ["2.0.0", "^1.2.0"],
    ["1.3.0", "~1.2.3"],
    ["0.3.0", "^0.2.3"],
    ["0.0.4", "^0.0.3"],
    ["1.7.0", "1.2 - 1.6"],
    ["20.0.0", ">20"],
    ["1.2.4", "1.2.3"],
  ];
  for (const [v, r] of yes) expect(satisfies(v, r), `${v} in ${r}`).toBe(true);
  for (const [v, r] of no) expect(satisfies(v, r), `${v} in ${r}`).toBe(false);
  for (const r of [
    "workspace:*",
    "latest",
    "github:a/b",
    "file:../x",
    "npm:x@1",
  ])
    expect(satisfies("1.0.0", r), r).toBeUndefined();
});

describe("what the programs of each system answer", () => {
  it("Linux", () => {
    expect(
      memInfo(
        "MemTotal:       65718060 kB\nMemFree: 1 kB\nMemAvailable:   30718060 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB",
      ),
    ).toEqual({
      total: 65718060 * 1024,
      available: 30718060 * 1024,
      swap: 0,
      swapFree: 0,
    });
    expect(
      pressure("some avg10=12.50 avg60=3.10 avg300=0 total=1\nfull avg10=0"),
    ).toBe("tasks waited 12.50% of the last 10 s and 3.10% of the last minute");
    expect(
      statLine(
        "42 (tmux: (a) b) S 1 42 42 0 -1 4194560 1 2 3 4 700 300 0 0 20 0 1 0 5000 1000 256 18446744073709551615",
      ),
    ).toMatchObject({
      pid: 42,
      name: "tmux: (a) b",
      parent: 1,
      ticks: 1000,
      start: 5000,
      pages: 256,
    });
    expect(
      listening(
        "  sl  local_address rem_address   st\n   0: 0100007F:1538 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 777 1\n   1: 00000000:0BB8 00000000:0000 0A 0 0 0 0 0 778 1\n   2: 0100007F:1538 0100007F:9999 01 0 0 0 0 0 779 1",
      ),
    ).toEqual([
      { port: 5432, open: false, inode: "777" },
      { port: 3000, open: true, inode: "778" },
    ]);
  });
  it("macOS and Windows", () => {
    expect(
      psLines(
        "  501     1  12.5  204800 01-02:03:04 /Applications/VS Codium.app/Contents/MacOS/Electron\n    1     0   0.0   1000    05:00 /sbin/launchd",
      ),
    ).toEqual([
      {
        pid: 501,
        parent: 1,
        cpu: 12.5,
        bytes: 209715200,
        age: 93784,
        name: "Electron",
      },
      { pid: 1, parent: 0, cpu: 0, bytes: 1024000, age: 300, name: "launchd" },
    ]);
    expect(tasks('"node.exe","1234","Console","1","102,400 K"\r\n')).toEqual([
      { pid: 1234, parent: 0, name: "node.exe", bytes: 104857600 },
    ]);
  });
  it("an NVIDIA card", () => {
    expect(
      nvidiaLines("NVIDIA GeForce RTX 4090, 97, 22000, 24564, 71, 550.54\n"),
    ).toEqual([
      "GPU NVIDIA GeForce RTX 4090: 97% in use, 21.5 GB of 24.0 GB of its memory, 71 °C, driver 550.54",
    ]);
  });
});

it("processes of one program are one line, without what they were started with", () => {
  const list = [
    { pid: 1, parent: 0, name: "node", cpu: 50, bytes: 3 * 1024 ** 3 },
    { pid: 2, parent: 0, name: "node", cpu: 30, bytes: 1024 ** 3 },
    { pid: 3, parent: 0, name: "bash", cpu: 0, bytes: 1024 ** 2 },
  ];
  expect(processLines(list, undefined).join("\n")).toMatch(
    /node × 2: 80% of a thread, 4\.0 GB/,
  );
  expect(processLines(list, "bas")).toEqual([
    'Processes with "bas" in the name: 1',
    "  bash (3): 0% of a thread, 1 MB",
  ]);
});

it("what the project asks for, and what is there", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sys-"));
  const put = (f: string, t: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), t);
  };
  put(
    "package.json",
    JSON.stringify({
      engines: { node: ">=18" },
      packageManager: "pnpm@9.1.0",
      dependencies: { a: "^1.0.0", b: "^2.0.0", c: "1" },
      devDependencies: { d: "workspace:*" },
    }),
  );
  put(".tool-versions", "nodejs 20.1.0\n");
  put("go.mod", "module x\n\ngo 1.22\n");
  put("node_modules/a/package.json", '{"version":"1.4.0"}');
  put("node_modules/b/package.json", '{"version":"1.9.0"}');
  put("node_modules/d/package.json", '{"version":"0.0.0"}');
  expect(wantedVersions(dir)).toEqual([
    { name: "node", range: ">=18", file: "package.json" },
    { name: "pnpm", range: "9.1.0", file: "package.json" },
    { name: "node", range: "20.1.0", file: ".tool-versions" },
    { name: "go", range: ">=1.22", file: "go.mod" },
  ]);
  expect(installed(dir)).toEqual([
    "4 dependencies in package.json: 3 installed",
    "Not installed: c@1",
    "Another version: b: 1.9.0 is installed, ^2.0.0 is asked for",
  ]);
  fs.rmSync(dir, { recursive: true });
});

it("only known programs are started, and names of services are names", async () => {
  const { known, lines } = await runtimes([
    "node",
    "rm",
    "constructor",
    "$(id)",
  ]);
  expect(known.get("node")).toBe(process.versions.node);
  expect(lines.filter((l) => /not one that this can ask/.test(l))).toHaveLength(
    3,
  );
  for (const bad of ["", "-x", "a b", "a;b", "a/b", "$(x)"])
    expect(SERVICE.test(bad)).toBe(false);
});

describe("on this computer", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sys-"));
  const run = async (args: any) =>
    (await systemInspectImpl(args, { ide: testIde(dir).ide } as any))[0]
      .content;
  it("measures what there is", async () => {
    const t = await run({ what: "overview" });
    expect(t).toMatch(/Memory: [\d.]+ \wB of [\d.]+ \wB in use \(\d+%\)/);
    expect(t).toMatch(/Processor: \d+% in use/);
    expect(t).toMatch(/Disk of the workspace.*: [\d.]+ \wB free of/);
    expect(t).toMatch(/^GPU/m);
    expect(t).toMatch(/\d+ processes/);
    expect(t.length).toBeLessThan(4000);
    // nothing about who and where
    expect(t).not.toContain(os.hostname());
  });
  it("ports: one that is taken, by whom, and one that is free", async () => {
    const s = net.createServer().listen(0, "127.0.0.1");
    await new Promise((r) => s.once("listening", r));
    const { port } = s.address() as net.AddressInfo;
    const t = await run({ what: "ports", ports: [port] });
    expect(t).toMatch(new RegExp(`${port}: (taken|something answers)`));
    await new Promise((r) => s.close(r));
    expect(await run({ what: "ports", ports: [port] })).toContain(
      `${port}: free`,
    );
    await expect(run({ what: "ports", ports: ["x"] })).rejects.toThrow(
      /numbers from 1 to 65535/,
    );
  });
  it("a service needs a name", async () => {
    await expect(run({ what: "service", name: "a; rm" })).rejects.toThrow(
      /`name` is needed/,
    );
    expect(await run({ what: "service", name: "surely-not-there" })).toMatch(
      /knows no service|has no systemctl/,
    );
  });
});
