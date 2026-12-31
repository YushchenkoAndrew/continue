import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { fileGlobSearchImpl } from "core/tools/implementations/globSearch";
import { grepSearchImpl } from "core/tools/implementations/grepSearch";
import { findInWorkspace } from "core/util/workspacePath";
import { cancelCall, runBounded } from "core/tools/running";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { listFiles, searchText } from "./ripgrep";

/** The search tools with a real ripgrep over real folders. */

const bin = (() => {
  for (const at of [
    path.join(__dirname, "../../node_modules/@vscode/ripgrep/bin/rg"),
    "rg",
  ])
    try {
      execFileSync(at, ["--version"], { stdio: "ignore" });
      return at;
    } catch {
      // the next one
    }
  return "";
})();
const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "search-")));
const API = path.join(top, "api");
const WEB = path.join(top, "web");
const write = (p: string, text: string) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
};
const IGNORES = "!{**/node_modules/**,**/dist/**}";
const toolsOver = (...dirs: string[]) => {
  const folders = dirs.map((dir) => ({ dir }));
  const ide: any = {
    getWorkspaceDirs: async () => dirs.map((d) => pathToFileURL(d).href),
    fileExists: async (u: string) => fs.existsSync(new URL(u)),
    getSearchResults: (q: string, max?: number, n?: boolean) =>
      searchText(bin, folders, q, IGNORES, max, n),
    getFileResults: (q: string, max?: number) =>
      listFiles(bin, folders, q, IGNORES, max),
  };
  const extras: any = {
    ide,
    config: { selectedModelByRole: { chat: { contextLength: 32768 } } },
  };
  const text = (items: { content: string }[]) =>
    items.map((i) => i.content).join("\n");
  return {
    ide,
    grep: async (query: string) =>
      text(await grepSearchImpl({ query }, extras)),
    glob: async (pattern: string) =>
      text(await fileGlobSearchImpl({ pattern }, extras)),
  };
};

beforeAll(() => {
  write(
    `${API}/src/a.ts`,
    "export function load(id) {\n  return db.find(id);\n}\n",
  );
  write(
    `${API}/src/b.ts`,
    'import { load } from "./a";\nload(1);\nload(2);\nconst s = "a.b";\n',
  );
  write(`${API}/node_modules/x/i.ts`, "load(3);\n");
  write(`${API}/.gitignore`, "ignored.ts\n");
  write(`${API}/ignored.ts`, "load(4);\n");
  write(`${API}/long.min.js`, `${"x".repeat(5000)}load(${"y".repeat(5000)}\n`);
  write(
    `${API}/uk.txt`,
    Array.from({ length: 9000 }, (_, i) => `рядок ${i} є їжак 🦔`).join("\n"),
  );
  write(`${WEB}/src/a.ts`, "load(5);\n");
  for (let i = 0; i < 101; i++) write(`${WEB}/many/f${i}.css`, "");
});
afterAll(() => fs.rmSync(top, { recursive: true, force: true }));

describe.runIf(bin)("grep_search", () => {
  it("counts what is there and leaves out what is ignored", async () => {
    const r = await toolsOver(API).grep("load\\(\\d");
    expect(r).toContain("2 matches in 1 file.");
    expect(r).toContain("./src/b.ts\n");
    expect(r).toMatch(/^2:load\(1\);$/m);
    expect(r).not.toMatch(/node_modules|ignored\.ts/);
  });

  it("text that is no pattern is searched for as text, and that is said", async () => {
    const { grep } = toolsOver(API);
    const r = await grep("load(");
    expect(r).toMatch(
      /not a valid regular expression.*searched for as plain text/,
    );
    expect(r).toContain("4 matches in 3 files");
    expect(await grep("nothing(")).toMatch(
      /no results\. That is not a valid regular expression/,
    );
    expect(await grep("[a.b")).toContain("no results");
  });

  it("look-around, several lines and text that begins like an option", async () => {
    const { grep } = toolsOver(API);
    expect(await grep("load(?=\\(2)")).toContain("1 match in 1 file");
    expect(await grep("load\\(1\\);\\nload")).toContain("./src/b.ts");
    expect(await grep("load(1);\nload(2);")).toMatch(/src\/b\.ts|no results/);
    expect(await grep("--files")).toContain("no results");
    expect(await grep("\\bLOAD\\b")).toContain("case ignored");
  });

  it("characters are whole wherever the output was cut into pieces", async () => {
    const all = await searchText(
      bin,
      [{ dir: API }],
      "їжак",
      IGNORES,
      undefined,
      true,
    );
    expect(all).not.toContain("\uFFFD");
    expect(all.match(/їжак 🦔/g)).toHaveLength(9000);
    expect(await toolsOver(API).grep("їжак")).toContain("more than ");
  });

  it("a search that could not be made is an error, not 'no results'", async () => {
    const t = toolsOver(API);
    t.ide.getSearchResults = () =>
      searchText("/no/such/rg", [{ dir: API }], "x", IGNORES);
    await expect(t.grep("x")).rejects.toThrow(
      /not known whether there are matches/,
    );
    await expect(toolsOver(path.join(top, "gone")).grep("x")).rejects.toThrow(
      /not known whether/,
    );
  });

  it("one file that cannot be read does not take the others with it", async () => {
    fs.symlinkSync(path.join(top, "nowhere"), `${API}/src/broken.ts`);
    expect(await toolsOver(API).grep("db\\.find")).toContain(
      "1 match in 1 file",
    );
  });

  it("several workspace folders: each path says which, and leads to its file", async () => {
    const { grep, ide } = toolsOver(API, WEB);
    const r = await grep("load\\(\\d");
    expect(r).toContain("./api/src/b.ts");
    expect(r).toContain("./web/src/a.ts");
    expect(r).toContain("3 matches in 2 files");
    expect((await findInWorkspace("web/src/a.ts", ide)).uri).toBe(
      pathToFileURL(`${WEB}/src/a.ts`).href,
    );
    // nothing in the second folder is not a line of the last file of the first
    expect(await grep("db\\.find")).not.toContain("No matches found");
  });
});

describe.runIf(bin)("file_glob_search", () => {
  it("lists files; none is none", async () => {
    const { glob, ide } = toolsOver(API);
    for (const p of ["src/*.ts", "./src/*.ts", `${API}/src/*.ts`])
      expect((await glob(p)).split("\n").sort(), p).toEqual([
        "src/a.ts",
        "src/b.ts",
      ]);
    expect(await glob("**/*.rs")).toBe("The glob search returned no results.");
    expect(await ide.getFileResults("**/nope.ts", 6)).toEqual([]);
    expect(await toolsOver(API, WEB).glob("**/a.ts")).toBe(
      "api/src/a.ts\nweb/src/a.ts",
    );
  });

  it("says that there are more only when there are", async () => {
    const { glob } = toolsOver(WEB);
    expect(await glob("many/*.css")).toContain("truncated to the first 100");
    fs.rmSync(`${WEB}/many/f100.css`);
    const r = await glob("many/*.css");
    expect(r).not.toContain("truncated");
    expect(r.split("\n")).toHaveLength(100);
  });

  it("a pattern that is wrong is an error", async () => {
    await expect(toolsOver(API).glob("src/{a,b")).rejects.toThrow(
      /not known whether there are such files/,
    );
  });
});

describe("a search that nobody waits for", () => {
  it.skipIf(process.platform === "win32")(
    "its process ends with the call",
    async () => {
      const slow = path.join(top, "slow-rg");
      const pid = path.join(top, "pid");
      write(slow, `#!/bin/sh\necho $$ > "${pid}"\nexec sleep 30\n`);
      fs.chmodSync(slow, 0o755);
      const c = runBounded("grep_search", "rg1", () =>
        searchText(slow, [{ dir: API }], "x", IGNORES),
      );
      c.catch(() => {});
      await vi.waitFor(() =>
        expect(fs.readFileSync(pid, "utf8").trim()).not.toBe(""),
      );
      const id = Number(fs.readFileSync(pid, "utf8"));
      expect(() => process.kill(id, 0)).not.toThrow();
      cancelCall("rg1");
      await expect(c).rejects.toThrow("Cancelled by the user.");
      await vi.waitFor(() => expect(() => process.kill(id, 0)).toThrow());
    },
  );
});
