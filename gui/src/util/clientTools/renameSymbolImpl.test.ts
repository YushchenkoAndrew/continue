import { expect, it, vi } from "vitest";

const taken = vi.hoisted(() => ({ files: undefined as any[] | undefined }));
vi.mock("./multiFileApply", () => ({
  applyAsTransaction: async (_i: string, _t: string, files: any[]) => {
    taken.files = files;
    return { respondImmediately: true, output: [] };
  },
  startMultiFileApply: vi.fn(),
}));

import { renameSymbolImpl } from "./renameSymbolImpl";

const files: Record<string, string> = {
  "file:///w/a.ts": "export const old = 1;\r\nold;\r\n",
  "file:///w/b.ts": 'import { old } from "./a";\n',
  "file:///w/big.ts": "", // what the editor answers for a file it finds too large
  "file:///w/latin.ts": "// caf\uFFFD\nold;\n",
  "file:///w/node_modules/x/i.d.ts": "old;\n",
  "file:///other/c.ts": "old;\n",
};
const at = (filepath: string, line: number, character: number) => ({
  filepath,
  edits: [
    { filepath, line, character, endLine: line, endCharacter: character + 3 },
  ].map((e) => ({ ...e, newText: "fresh" })),
});
async function rename(edits: any[], newName = "fresh") {
  taken.files = undefined;
  const ide = {
    getWorkspaceDirs: async () => ["file:///w"],
    fileExists: async (u: string) => u in files,
    readFile: async (u: string) => files[u],
    getIdeInfo: async () => ({ ideType: "vscode" }),
    getOpenFiles: async () => [],
    languageQuery: async (q: any) =>
      q.kind === "rename"
        ? { supported: true, edits }
        : { supported: true, symbols: [] },
  };
  return renameSymbolImpl(
    { filepath: "a.ts", line: 1, column: 14, newName },
    "c",
    { ideMessenger: { ide }, dispatch: vi.fn(), getState: vi.fn() } as any,
  );
}

it("changes the names in all files and nothing else in them", async () => {
  await rename([
    {
      filepath: "file:///w/a.ts",
      edits: [
        ...at("file:///w/a.ts", 0, 13).edits,
        ...at("file:///w/a.ts", 1, 0).edits,
      ],
    },
    at("file:///w/b.ts", 0, 9),
  ]);
  expect(taken.files!.map((f) => f.text)).toEqual([
    "export const fresh = 1;\r\nfresh;\r\n",
    'import { fresh } from "./a";\n',
  ]);
});

it.each([
  ["a library", "file:///w/node_modules/x/i.d.ts", /not part of the project/],
  ["another project", "file:///other/c.ts", /not part of the project/],
  ["a file that is too large", "file:///w/big.ts", /cannot be read as text/],
  ["a file that is not UTF-8", "file:///w/latin.ts", /cannot be read as text/],
])("nothing is changed when it would change %s", async (_, uri, why) => {
  await expect(
    rename([at("file:///w/a.ts", 0, 13), at(uri, 0, 0)]),
  ).rejects.toThrow(why);
  expect(taken.files).toBeUndefined();
});

it("edits made for another version of the file, and names that are none", async () => {
  await expect(rename([at("file:///w/a.ts", 40, 0)])).rejects.toThrow(
    /another version/,
  );
  await expect(rename([], "a b")).rejects.toThrow(/not a valid identifier/);
  expect(taken.files).toBeUndefined();
});
