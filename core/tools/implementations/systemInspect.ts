import * as os from "node:os";
import { fileURLToPath } from "node:url";

import type { ToolImpl } from ".";
import type { IDE } from "../..";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import {
  containers,
  installed,
  ports,
  runtimes,
  service,
  SERVICE,
  wantedVersions,
} from "../system/environment";
import {
  disks,
  graphics,
  memory,
  processes,
  processLines,
  processor,
} from "../system/measure";
import { satisfies } from "../system/versions";

const wrong = (m: string) =>
  new ContinueError(ContinueErrorReason.InvalidArguments, m);

async function folder(ide: IDE): Promise<string | undefined> {
  const first = (await ide.getWorkspaceDirs())[0];
  return first && /^file:/i.test(first) ? fileURLToPath(first) : undefined;
}

export const systemInspectImpl: ToolImpl = async (args, extras) => {
  const what = String(args.what ?? "overview");
  const name = typeof args.name === "string" ? args.name.trim() : "";
  const dir = await folder(extras.ide);
  const where =
    { linux: "Linux", darwin: "macOS", win32: "Windows" }[
      process.platform as string
    ] ?? process.platform;
  const work = async (): Promise<string[]> => {
    switch (what) {
      case "memory":
        return memory();
      case "cpu":
        return processor();
      case "disk":
        return disks([
          ...(dir ? [{ name: "the workspace", dir }] : []),
          { name: "the home folder", dir: os.homedir() },
          { name: "temporary files", dir: os.tmpdir() },
        ]);
      case "gpu":
        return graphics();
      case "processes": {
        const { list, note } = await processes();
        return processLines(list, name || undefined, note);
      }
      case "ports": {
        const given = (
          Array.isArray(args.ports)
            ? args.ports
            : args.ports !== undefined
              ? [args.ports]
              : []
        ).map(Number);
        if (
          given.some((p: number) => !Number.isInteger(p) || p < 1 || p > 65535)
        )
          throw wrong("`ports` are numbers from 1 to 65535.");
        return ports(given);
      }
      case "runtimes": {
        const wanted = dir ? wantedVersions(dir) : [];
        const names = name ? name.split(/[\s,]+/) : undefined;
        const { known, lines } = await runtimes(names);
        const more = wanted.filter((w) => !known.has(w.name));
        if (!names && more.length > 0)
          (await runtimes([...new Set(more.map((w) => w.name))])).known.forEach(
            (v, k) => known.set(k, v),
          );
        return [
          ...lines,
          ...wanted.map((w) => {
            const v = known.get(w.name);
            const ok = v ? satisfies(v, w.range) : undefined;
            return `The project wants ${w.name} ${w.range} (${w.file}): ${v === undefined ? (known.has(w.name) ? "it is not there" : "not checked") : ok === undefined ? `${v} is there, and whether that fits cannot be told` : ok ? `${v} fits` : `${v} does NOT fit`}`;
          }),
        ];
      }
      case "dependencies":
        if (!dir) throw wrong("The workspace is not on this computer.");
        return installed(dir);
      case "service":
        if (!SERVICE.test(name))
          throw wrong(
            "`name` is needed: the name of a service, for example postgresql.",
          );
        return service(name);
      case "containers":
        return containers();
      default: {
        const { list, note } = await processes();
        return [
          ...(await memory()),
          ...(await processor()),
          ...disks([
            ...(dir ? [{ name: "the workspace", dir }] : []),
            { name: "the home folder", dir: os.homedir() },
          ]),
          ...(await graphics()),
          "",
          ...processLines(list, undefined, note),
        ];
      }
    }
  };
  const lines = await work();
  return [
    {
      name: `System: ${what}${name ? ` ${name}` : ""}`,
      description: "",
      content: [
        `${where} ${os.release()}, measured now. Nothing was changed.`,
        ...lines,
      ].join("\n"),
    },
  ];
};
