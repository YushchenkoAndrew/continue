import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import type { ToolExtras } from "../..";
import {
  getProjectMemoryImpl,
  updateProjectMemoryImpl,
} from "../implementations/projectMemory";
import { factsFor } from "./knowledge";
import { parseDoc, PROJECT_SECTIONS } from "./memoryStore";

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "know-")));
const at = (u: string) => (u.startsWith("file:") ? fileURLToPath(u) : u);
const ide: any = {
  getWorkspaceDirs: async () => [pathToFileURL(dir).toString()],
  fileExists: async (u: string) => fs.existsSync(at(u)),
  readFile: async (u: string) => fs.readFileSync(at(u), "utf8"),
  writeFile: async (u: string, text: string) => {
    fs.mkdirSync(path.dirname(at(u)), { recursive: true });
    fs.writeFileSync(at(u), text);
  },
  saveFile: async () => {},
  openFile: async () => {},
  getFileStats: async () => ({}),
};
const extras = { ide } as unknown as ToolExtras;
const write = (f: string, text: string) =>
  ide.writeFile(path.join(dir, f), text);
const add = async (args: object) =>
  (
    await updateProjectMemoryImpl(
      { op: "add", status: "verified", ...args },
      extras,
    )
  )[0].content;
const read = async (args = {}) =>
  (await getProjectMemoryImpl(args, extras))[0].content;
const memory = path.join(dir, ".continue/memory/project.md");

beforeEach(async () => {
  fs.rmSync(dir, { recursive: true, force: true });
  await write(
    "src/orders/orders.service.ts",
    "export class OrdersService {}\n",
  );
  await write("src/db.ts", "export const db = 1;\n");
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("facts about the project", () => {
  it("know the files that show them, and are doubted when those change", async () => {
    expect(
      await add({
        section: "architecture",
        text: "Orders are only written through OrdersService",
        files: ["src/orders/orders.service.ts"],
      }),
    ).toContain(
      "marked for a new check when src/orders/orders.service.ts changes",
    );
    await add({
      section: "architecture",
      text: "src/db.ts holds the one connection",
    });
    expect(fs.readFileSync(memory, "utf8")).toMatch(
      /- \[verified\] Orders are only .* <!-- seen \d{4}-\d\d-\d\d: src\/orders\/orders\.service\.ts@[0-9a-f]{8} -->/,
    );
    // the note is not the model's business
    expect(await read()).not.toContain("<!--");
    expect(await read()).toContain("- [verified] Orders are only");

    await write("src/orders/orders.service.ts", "// rewritten\n");
    const now = await read({ section: "architecture" });
    expect(now).toMatch(
      /- \[check again: src\/orders\/orders\.service\.ts changed since [\d-]+\] Orders are only/,
    );
    expect(now).toContain("- [verified] src/db.ts holds");
    expect(now).toContain("1 to check again");
    fs.rmSync(path.join(dir, "src/db.ts"));
    expect(await read()).toContain("[check again: src/db.ts is gone]");

    // checked: it holds for the file as it is now
    await updateProjectMemoryImpl(
      {
        op: "update",
        section: "architecture",
        match: "Orders are only",
        text: "Orders are written through OrdersService and the import job",
        files: ["src/orders/orders.service.ts"],
        status: "verified",
      },
      extras,
    );
    const after = await read();
    expect(after).toContain(
      "- [verified] Orders are written through OrdersService and the import job",
    );
    expect(after).not.toContain("Orders are only");
  });

  it("a file that is not there is refused; a fact without one is told so", async () => {
    await expect(
      add({
        section: "decisions",
        text: "We use queues",
        files: ["src/queue.ts"],
      }),
    ).rejects.toThrow("No such file: src/queue.ts");
    expect(fs.existsSync(memory)).toBe(false);
    expect(
      await add({ section: "decisions", text: "We use queues" }),
    ).toContain("cannot be told when it is out of date");
  });

  it("a file from before, or edited by hand, is read as before", async () => {
    await write(
      ".continue/memory/project.md",
      "# Project memory\n\n## conventions\n- [verified] Tests end in .e2e-spec.ts\n- by hand <!-- seen yesterday: x -->\n",
    );
    expect(await read()).toBe(
      "## conventions\n- [verified] Tests end in .e2e-spec.ts\n- by hand <!-- seen yesterday: x -->",
    );
    await add({ section: "conventions", text: "Errors are English" });
    expect(fs.readFileSync(memory, "utf8")).toContain(
      "- [verified] Tests end in .e2e-spec.ts\n",
    );
  });

  it("a task gets those it is about, then conventions, and not the rest", () => {
    const doc = parseDoc(
      [
        "## architecture",
        "- [verified] Orders are only written through OrdersService",
        "- [verified] The invoice PDF is rendered by a worker",
        "- [verified] Payments are retried three times <!-- seen 2026-01-01: src/pay.ts@12345678 -->",
        "## conventions",
        "- [verified] Dates are UTC",
      ].join("\n"),
      PROJECT_SECTIONS,
    );
    const texts = (task: string, files: string[] = []) =>
      factsFor(doc, task, files, 3).map((f) => f.entry.text);
    expect(texts("Fix the total of orders written by OrdersService")).toEqual([
      "Orders are only written through OrdersService",
      "Dates are UTC",
    ]);
    expect(texts("Why does it hang?", ["src/pay.ts"])).toEqual([
      "Payments are retried three times",
      "Dates are UTC",
    ]);
    expect(texts("Rename the logo")).toEqual(["Dates are UTC"]);
  });
});
