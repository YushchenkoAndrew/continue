import { describe, expect, it } from "vitest";

import { EditHistory } from "./history";
import { applyResolved } from "./proposal";
import {
  FileOperation,
  PreparedEdit,
  WorkspacePort,
  applyTransaction,
  changedRegion,
} from "./transaction";

/** An in-memory workspace; `failOn` makes the editor stop part way, as with a failed file op. */
function workspace(
  initial: Record<string, string>,
  opts: { failOn?: string; dirty?: string[]; readOnly?: string[] } = {},
) {
  const files = new Map(Object.entries(initial));
  let applies = 0;
  const port: WorkspacePort = {
    read: async (uri) =>
      files.has(uri)
        ? { text: files.get(uri)!, dirty: !!opts.dirty?.includes(uri) }
        : undefined,
    isWritable: (uri) => !opts.readOnly?.includes(uri),
    apply: async (edits: PreparedEdit[]) => {
      applies++;
      for (const e of edits) {
        if (e.uri === opts.failOn && applies === 1) return false;
        if (e.type === "create") files.set(e.uri, e.content);
        else if (e.type === "delete") files.delete(e.uri);
        else if (e.type === "rename") {
          files.set(e.to, files.get(e.uri)!);
          files.delete(e.uri);
        } else files.set(e.uri, applyResolved(files.get(e.uri)!, e.changes));
      }
      return true;
    },
  };
  return { port, files, applies: () => applies };
}

const A = "export const a = 1;\nexport const keep = true;\n";
const B = "import { a } from './a';\nconsole.log(a);\n";

const rename = (text: string, uri: string): FileOperation => ({
  type: "modify",
  uri,
  base: text,
  changes: [
    {
      start: text.indexOf(" a ") + 1,
      end: text.indexOf(" a ") + 2,
      replacement: "alpha",
    },
  ],
});

const snapshot = (files: Map<string, string>) =>
  JSON.stringify([...files].sort());

async function run(
  ws: ReturnType<typeof workspace>,
  ops: FileOperation[],
  confirm?: () => Promise<boolean>,
) {
  const history = new EditHistory();
  const result = await applyTransaction(ws.port, ops, {
    history,
    description: "Apply diff",
    confirm,
  });
  return { result, history };
}

describe("applyTransaction", () => {
  const ops = () => [
    rename(A, "a"),
    rename(B, "b"),
    { type: "create", uri: "c", content: "new\n" } as const,
    { type: "delete", uri: "d", base: "old\n" } as const,
  ];
  const start = { a: A, b: B, d: "old\n" };

  it("applies modifications, creations and deletions in one edit and records them", async () => {
    const ws = workspace(start);
    const { result, history } = await run(ws, ops());
    expect(result.status).toBe("applied");
    expect(ws.applies()).toBe(1);
    expect(ws.files.get("a")).toContain("const alpha = 1");
    expect(ws.files.get("c")).toBe("new\n");
    expect(ws.files.has("d")).toBe(false);
    expect(history.list()).toHaveLength(4);
    expect(new Set(history.list().map((e) => e.group)).size).toBe(1);
  });

  it.each([
    ["a target is missing", { a: A, d: "old\n" }, {}, "missing"],
    ["a file to create exists", { ...start, c: "x" }, {}, "already-exists"],
    [
      "one file no longer matches",
      { ...start, b: "// rewritten\n" },
      {},
      "original-changed",
    ],
    [
      "a deletion target has unsaved changes",
      start,
      { dirty: ["d"] },
      "unsaved-changes",
    ],
    [
      "a file to delete has other content",
      { ...start, d: "newer\n" },
      {},
      "original-changed",
    ],
    ["a file is read-only", start, { readOnly: ["b"] }, "read-only"],
  ])("changes nothing when %s", async (_name, files, opts, reason) => {
    const ws = workspace(files as Record<string, string>, opts);
    const before = snapshot(ws.files);
    let asked = false;
    const { result, history } = await run(
      ws,
      ops(),
      async () => (asked = true),
    );
    expect(result).toMatchObject({ status: "conflict", reason });
    expect(snapshot(ws.files)).toBe(before);
    expect(asked).toBe(false);
    expect(ws.applies()).toBe(0);
    expect(history.list()).toHaveLength(0);
  });

  it("shows every file, including new and deleted ones, before anything changes", async () => {
    const ws = workspace(start);
    const seen: string[] = [];
    const history = new EditHistory();
    const result = await applyTransaction(ws.port, ops(), {
      history,
      description: "Apply diff",
      confirm: async (files) => {
        seen.push(...files.map((f) => `${f.type}:${f.uri}`));
        expect(ws.files.has("c")).toBe(false);
        return false;
      },
    });
    expect(seen).toEqual(["modify:a", "modify:b", "create:c", "delete:d"]);
    expect(result.status).toBe("cancelled");
    expect(ws.applies()).toBe(0);
    expect(history.list()).toHaveLength(0);
  });

  it("applies nothing when a file changes while the preview is open", async () => {
    const ws = workspace(start);
    const { result } = await run(ws, ops(), async () => {
      ws.files.set("b", "// someone else\n");
      return true;
    });
    expect(result).toMatchObject({
      status: "conflict",
      uri: "b",
      stage: "after-preview",
    });
    expect(ws.files.get("a")).toBe(A);
    expect(ws.files.has("c")).toBe(false);
    expect(ws.applies()).toBe(0);
  });

  it("keeps the user's edit elsewhere in a file made during the preview", async () => {
    const ws = workspace(start);
    const { result } = await run(ws, ops(), async () => {
      ws.files.set("a", "// header\n" + A);
      return true;
    });
    expect(result.status).toBe("applied");
    expect(ws.files.get("a")).toBe(
      "// header\nexport const alpha = 1;\nexport const keep = true;\n",
    );
  });

  it.each(["b", "c", "d"])(
    "puts back what was done when the editor stops at %s, and records nothing",
    async (failOn) => {
      const ws = workspace(start, { failOn });
      const before = snapshot(ws.files);
      const { result, history } = await run(ws, ops());
      expect(result).toEqual({ status: "failed", damaged: [] });
      expect(snapshot(ws.files)).toBe(before);
      expect(history.list()).toHaveLength(0);
    },
  );

  it("skips a file that is already as wanted, and reports a no-op when all are", async () => {
    const done = A.replace(" a ", " alpha ");
    const ws = workspace({ a: done });
    const { result } = await run(ws, [rename(A, "a")]);
    expect(result.status).toBe("noop");
  });
});

describe("changedRegion", () => {
  const apply = (base: string, content: string) =>
    applyResolved(
      base,
      changedRegion(base, content).map((c, i) => ({
        ...c,
        id: `${i}`,
        moved: false,
      })),
    );

  it.each([
    ["a\nb\nc\n", "a\nB\nc\n"],
    ["a\nb\nc", "a\nb\nc\nd"],
    ["a\nb\nc\n", "c\n"],
    ["aaaa\n", "aa\n"],
    ["", "x\n"],
    ["x\n", ""],
    ["one\ntwo\n", "zero\none\ntwo\n"],
    ["abc", "abc\n"],
  ])("turns %j into %j", (base, content) => {
    expect(apply(base, content)).toBe(content);
  });

  it("covers whole lines only", () => {
    const [change] = changedRegion(
      "x = 1;\ny = 2;\nz = 3;\n",
      "x = 1;\ny = 20;\nz = 3;\n",
    );
    expect(change).toMatchObject({ replacement: "y = 20;\n" });
  });
});

describe("an edit the editor refuses because a file was reloaded under it", () => {
  const refusing = (other: string) => {
    const ws = workspace({ a: A, b: B });
    ws.port.apply = async () => {
      // the file on disk changed (a checkout, another program) and was reloaded
      ws.files.set("a", other);
      return false;
    };
    return ws;
  };

  it("is a conflict when nothing of ours is in the file, not a damaged file", async () => {
    const ws = refusing(`// header\n${A}`);
    const { result } = await run(ws, [rename(A, "a"), rename(B, "b")]);
    expect(result).toMatchObject({
      status: "conflict",
      uri: "a",
      reason: "original-changed",
    });
    expect(ws.files.get("b")).toBe(B);
  });

  it("still asks for the file to be checked when our change may be in it", async () => {
    const ws = refusing(`${A.replace(" a ", " alpha ")}// more\n`);
    const { result } = await run(ws, [rename(A, "a"), rename(B, "b")]);
    expect(result).toEqual({ status: "failed", damaged: ["a"] });
  });
});
