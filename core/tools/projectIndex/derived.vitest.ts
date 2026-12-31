import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { worldIde } from "../reliability/world";
import { fromEachFile } from "./derived";
import { getProjectIndex, toFileUri } from "./projectIndex";
import { workspaceChanged } from "../../util/workspaceVersion";

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "derived-")));
beforeAll(() => {
  for (const n of ["a", "b", "c"])
    fs.writeFileSync(path.join(dir, `${n}.ts`), `export const ${n} = 1;\n`);
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

it("reads a file again only when it has changed, or is open in the editor", async () => {
  const read: string[] = [];
  let open: string[] = [];
  const real = worldIde(dir);
  const ide: any = {
    ...real,
    getOpenFiles: async () => open,
    readFile: async (u: string) => {
      read.push(path.basename(u));
      return real.readFile(u);
    },
  };
  const ask = async () => {
    const index = await getProjectIndex(ide);
    read.length = 0;
    const r = await fromEachFile(
      ide,
      index,
      index.sourceFiles,
      "size",
      (t) => t.length,
    );
    return [Object.fromEntries(r), [...read].sort()];
  };
  expect(await ask()).toEqual([
    { "a.ts": 20, "b.ts": 20, "c.ts": 20 },
    ["a.ts", "b.ts", "c.ts"],
  ]);
  expect(await ask()).toEqual([{ "a.ts": 20, "b.ts": 20, "c.ts": 20 }, []]);

  fs.writeFileSync(path.join(dir, "b.ts"), "export const other = 1;\n");
  fs.utimesSync(
    path.join(dir, "b.ts"),
    new Date(),
    new Date(Date.now() + 5000),
  );
  workspaceChanged([pathToFileURL(path.join(dir, "b.ts")).toString()], false);
  expect(await ask()).toEqual([
    { "a.ts": 20, "b.ts": 24, "c.ts": 20 },
    ["b.ts"],
  ]);

  // what is open can hold text that is not on the disk
  open = [toFileUri(await getProjectIndex(ide), "c.ts")];
  expect((await ask())[1]).toEqual(["c.ts"]);
  expect((await ask())[1]).toEqual(["c.ts"]);

  // another question has its own answers
  const index = await getProjectIndex(ide);
  expect([
    ...(await fromEachFile(ide, index, ["a.ts"], "first", (t) => t[0])),
  ]).toEqual([["a.ts", "e"]]);
});

it("files that could not be read at first do not share an answer", async () => {
  const real = worldIde(dir);
  let broken = true;
  const ide: any = {
    ...real,
    getOpenFiles: async () => [],
    readFile: async (u: string) => {
      if (broken) throw new Error("busy");
      return real.readFile(u);
    },
  };
  workspaceChanged();
  const index = await getProjectIndex(ide, { force: true });
  broken = false;
  const r = await fromEachFile(ide, index, ["a.ts", "b.ts"], "text", (t) => t);
  expect(r.get("a.ts")).toContain("const a");
  expect(r.get("b.ts")).toContain("const other");
});
