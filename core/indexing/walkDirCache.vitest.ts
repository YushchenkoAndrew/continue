import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import ignore from "ignore";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { walkDir, walkDirCache } from "./walkDir";

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "walk-")));
const root = pathToFileURL(dir).toString();
const listDir = vi.fn(async (u: string) =>
  fs
    .readdirSync(new URL(u), { withFileTypes: true })
    .map((e): [string, any] => [e.name, e.isDirectory() ? 2 : 1]),
);
const ide: any = {
  listDir,
  readFile: async (u: string) => fs.readFileSync(new URL(u), "utf8"),
};
const write = (f: string, text = "x") => {
  fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
  fs.writeFileSync(path.join(dir, f), text);
};
const files = async (o = {}) =>
  (await walkDir(root, ide, { returnRelativeUrisPaths: true, ...o })).sort();

beforeEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  write("src/a.ts");
  write("src/dist/out.js");
  write("dist/bundle.js");
  walkDirCache.invalidate();
  listDir.mockClear();
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

it("a listing of everything does not change what the index leaves out, nor the other way round", async () => {
  const all = { overrideDefaultIgnores: ignore() };
  const everything = ["dist/bundle.js", "src/a.ts", "src/dist/out.js"];
  expect(await files(all)).toEqual(everything);
  expect(await files()).toEqual(["src/a.ts"]);
  expect(await files(all)).toEqual(everything);
});

it("a file that is saved leaves the listing as it is; a new one and an ignore file do not", async () => {
  await files();
  const reads = listDir.mock.calls.length;
  walkDirCache.saved(`${root}/src/a.ts`);
  await files();
  expect(listDir.mock.calls.length).toBe(reads);

  write("src/b.ts");
  walkDirCache.saved(`${root}/src/b.ts`);
  await Promise.resolve();
  expect(await files()).toEqual(["src/a.ts", "src/b.ts"]);

  write("src/.gitignore", "b.ts\n");
  walkDirCache.saved(`${root}/src/.gitignore`);
  expect(await files()).toEqual(["src/a.ts"]);
  write("src/.gitignore", "a.ts\n");
  walkDirCache.saved(`${root}/src/.gitignore`);
  expect(await files()).toEqual(["src/b.ts"]);
});
