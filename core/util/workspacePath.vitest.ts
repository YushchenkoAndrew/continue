import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IDE } from "..";
import { planPatchFromIde } from "../edit/applyPatch/planFromIde";
import { resolveEditPath } from "../edit/resolveEditPath";
import { checkCall } from "../tools/approval/boundary";
import {
  applyPatchTool,
  createNewFileTool,
  lsTool,
  multiEditTool,
  readFileTool,
} from "../tools/definitions";
import FileSystemIde from "./filesystem";
import { inferResolvedUriFromRelativePath } from "./ideUtils";
import { resolveInputPath } from "./pathResolver";
import { findInWorkspace, placeInWorkspace } from "./workspacePath";

/**
 * Paths as models, patches and editors write them, on a real disk. The names of the folders and
 * files have characters that VS Code escapes and Node does not.
 */

const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "paths-")));
const API = `${top}/app+test (1)`;
const WEB = `${top}/web`;
const OUT = `${top}/out`;
/** As `vscode.Uri.toString()` does. */
const vscodeUri = (p: string) =>
  `file://${p.split("/").map(encodeURIComponent).join("/").replace(/\(/g, "%28").replace(/\)/g, "%29")}`;
const ideOf = (...dirs: string[]) => {
  const ide = new (FileSystemIde as any)(dirs[0]);
  ide.getWorkspaceDirs = async () => dirs.map(vscodeUri);
  ide.getFileResults = async () => [];
  return ide as IDE;
};
const one = ideOf(API);
const two = ideOf(API, WEB);
const write = (p: string, text = p) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
};
const onDisk = (uri: string | undefined) =>
  uri && decodeURIComponent(uri.replace("file://", ""));

beforeAll(() => {
  write(`${API}/src/a.ts`);
  write(`${API}/src/schema.ts`);
  write(`${API}/src/app/[id]/(auth)/page #1.tsx`);
  write(`${API}/src/Привіт світ.ts`);
  write(`${API}/src/100%.ts`);
  write(`${API}/only-api/x.ts`);
  write(`${WEB}/src/a.ts`);
  write(`${WEB}/pages/index.ts`);
  write(`${OUT}/secret.txt`);
  fs.symlinkSync(OUT, `${API}/link`);
  fs.symlinkSync(`${OUT}/secret.txt`, `${API}/src/linked.ts`);
  fs.symlinkSync(`${API}/src`, `${API}/inner`);
  fs.symlinkSync(`${OUT}/not-there.ts`, `${API}/dangling.ts`);
});
afterAll(() => fs.rmSync(top, { recursive: true, force: true }));

describe("a file of the workspace is the same file, however it is written", () => {
  const NAMES = [
    "src/a.ts",
    "src/app/[id]/(auth)/page #1.tsx",
    "src/Привіт світ.ts",
    "src/100%.ts",
  ];
  it.each(NAMES)("%s", async (name) => {
    const file = `${API}/${name}`;
    const uris = new Set<string>();
    for (const given of [
      name,
      `./${name}`,
      ` ${name} `,
      `"${name}"`,
      name.replaceAll("/", "\\"),
      `src/../${name}`,
      file,
      `${API}/src/../${name}`,
      vscodeUri(file),
      pathToFileURL(file).href,
    ]) {
      const found = await findInWorkspace(given, one);
      expect(onDisk(found.uri), given).toBe(file);
      expect(found, given).toMatchObject({ path: name, outside: false });
      uris.add(found.uri!);
      expect((await resolveEditPath(given, one)).uri, given).toBe(found.uri);
      const read = await resolveInputPath(one, given);
      expect(read, given).toMatchObject({
        uri: found.uri,
        isWithinWorkspace: true,
      });
    }
    // one key for what is remembered about the file
    expect(uris.size).toBe(1);
  });

  it("a name that is not there is not found, and nothing similar is taken", async () => {
    for (const p of ["ma.ts", "a.ts", "src/A.tsx", "rc/a.ts", ""])
      expect((await findInWorkspace(p, one)).uri ?? "none", p).toBe(
        p === "" ? vscodeUri(API) : "none",
      );
    const open = ideOf(API);
    open.getCurrentFile = async () => ({
      path: vscodeUri(`${API}/src/schema.ts`),
      isUntitled: false,
      contents: "",
    });
    expect(onDisk(await inferResolvedUriFromRelativePath("ma.ts", open))).toBe(
      `${API}/ma.ts`,
    );
  });
});

describe("the workspace is not left without asking", () => {
  const OUTSIDE = [
    "../out/secret.txt",
    "src/../../out/secret.txt",
    "src\\..\\..\\out\\secret.txt",
    `${OUT}/secret.txt`,
    `${API}/../out/secret.txt`,
    `file://${encodeURI(OUT)}/secret.txt`,
    `${vscodeUri(API)}/%2e%2e/out/secret.txt`,
    "link/secret.txt",
    "src/linked.ts",
    `${API}/link/secret.txt`,
  ];
  const policy = async (tool: any, args: any, ide = one) =>
    tool.evaluateToolCallPolicy(
      "allowedWithoutPermission",
      args,
      await checkCall(tool, args, ide, "c"),
    );

  it.each(OUTSIDE)("%s", async (filepath) => {
    expect(await policy(readFileTool, { filepath })).toBe(
      "allowedWithPermission",
    );
    const args = {
      filepath,
      edits: [{ old_string: "secret", new_string: "x" }],
    };
    await expect(checkCall(multiEditTool, args, one, "c")).rejects.toThrow(
      /outside of the workspace/,
    );
    const patch = `*** Begin Patch\n*** Update File: ${filepath}\n@@\n-${OUT}/secret.txt\n+x\n*** End Patch`;
    await expect(
      checkCall(applyPatchTool, { patch }, one, "c"),
    ).rejects.toThrow(/outside of the workspace/);
  });

  it("what is inside is not asked about, also over a link that stays inside", async () => {
    for (const filepath of ["src/a.ts", "inner/a.ts", `${API}/src/a.ts`])
      expect(await policy(readFileTool, { filepath }), filepath).toBe(
        "allowedWithoutPermission",
      );
    expect(await policy(lsTool, { dirPath: "link" })).toBe(
      "allowedWithPermission",
    );
    expect(await policy(lsTool, {})).toBe("allowedWithoutPermission");
  });

  it("a new file outside always asks, and its card says so", async () => {
    for (const filepath of [
      "../out/new.ts",
      `${OUT}/new.ts`,
      "link/new.ts",
      "link/deep/er/new.ts",
      "dangling.ts",
    ]) {
      const args = { filepath, contents: "x" };
      expect(await policy(createNewFileTool, args), filepath).toBe(
        "allowedWithPermission",
      );
      const { plan }: any = await checkCall(createNewFileTool, args, one, "c");
      expect(plan.shown.notes.join(), filepath).toContain(
        "outside of the workspace",
      );
    }
    const inside: any = await checkCall(
      createNewFileTool,
      { filepath: `${API}/src/new.ts`, contents: "x" },
      one,
      "c",
    );
    expect(onDisk(inside.plan.run.uri)).toBe(`${API}/src/new.ts`);
    expect(inside.plan.shown).toMatchObject({ path: "src/new.ts", notes: [] });
    // a patch does not add files over such a link
    const patch =
      "*** Begin Patch\n*** Add File: link/new.ts\n+x\n*** End Patch";
    await expect(
      checkCall(applyPatchTool, { patch }, one, "c"),
    ).rejects.toThrow(/outside of the workspace/);
  });
});

describe("several workspace folders", () => {
  it("a file that two of them have is not guessed", async () => {
    for (const act of [
      () => findInWorkspace("src/a.ts", two),
      () => resolveInputPath(two, "src/a.ts"),
      () => resolveEditPath("src/a.ts", two),
    ])
      await expect(act()).rejects.toThrow(
        `src/a.ts is in 2 workspace folders: ${API}/src/a.ts, ${WEB}/src/a.ts. Use one of these full paths.`,
      );
    // and the full path works, as does the name of the folder in front
    expect(onDisk((await findInWorkspace(`${WEB}/src/a.ts`, two)).uri)).toBe(
      `${WEB}/src/a.ts`,
    );
    expect(onDisk((await findInWorkspace("web/src/a.ts", two)).uri)).toBe(
      `${WEB}/src/a.ts`,
    );
    expect(onDisk((await findInWorkspace("pages/index.ts", two)).uri)).toBe(
      `${WEB}/pages/index.ts`,
    );
  });

  it("a new file goes where its folder is, or the full path is asked for", async () => {
    const to = async (p: string) =>
      onDisk((await placeInWorkspace(p, two)).uri);
    expect(await to("pages/new.ts")).toBe(`${WEB}/pages/new.ts`);
    expect(await to("only-api/deep/new.ts")).toBe(
      `${API}/only-api/deep/new.ts`,
    );
    expect(await to("web/src/new.ts")).toBe(`${WEB}/src/new.ts`);
    expect(await to(`${WEB}/lib/new.ts`)).toBe(`${WEB}/lib/new.ts`);
    for (const p of ["src/new.ts", "new.ts", "nowhere/new.ts"])
      await expect(to(p), p).rejects.toThrow("Use the full path");
    const [added] = await planPatchFromIde(
      "*** Begin Patch\n*** Add File: pages/n.ts\n+x\n*** End Patch",
      two,
    );
    expect(onDisk(added.uri)).toBe(`${WEB}/pages/n.ts`);
    const { plan }: any = await checkCall(
      createNewFileTool,
      { filepath: "pages/new.ts", contents: "x" },
      two,
      "c",
    );
    expect(plan.shown.path).toBe("web/pages/new.ts");
  });

  it("a folder inside of another one: the inner one has the file", async () => {
    const nested = ideOf(top, API);
    expect(await findInWorkspace(`${API}/src/a.ts`, nested)).toMatchObject({
      path: "src/a.ts",
      outside: false,
    });
  });
});

it("Windows paths, by their text", async () => {
  const has = new Set(["file:///c%3A/Work/my%20app/src/a.ts"]);
  const ide = {
    getWorkspaceDirs: async () => ["file:///c%3A/Work/my%20app"],
    fileExists: async (u: string) => has.has(u),
  };
  for (const p of [
    "C:\\Work\\my app\\src\\a.ts",
    "c:/Work/my app/src/a.ts",
    "src\\a.ts",
    "file:///C:/Work/my%20app/src/a.ts",
  ])
    expect(await findInWorkspace(p, ide), p).toEqual({
      path: "src/a.ts",
      outside: false,
      uri: [...has][0],
    });
  expect(
    await findInWorkspace("D:\\Work\\my app\\src\\a.ts", ide),
  ).toMatchObject({ outside: true, uri: undefined });
});
