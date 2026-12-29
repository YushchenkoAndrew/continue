import { applyProposal } from "core/edit/proposal/engine";
import { EditHistory } from "core/edit/proposal/history";
import { createProposal } from "core/edit/proposal/proposal";
import { beforeEach, describe, expect, it, vi } from "vitest";

// A small in-memory stand-in for the parts of the VS Code API the port uses. It is not an
// extension host: it checks what the port asks the editor to do and what the document becomes.
const state = vi.hoisted(() => ({
  applied: [] as {
    uri: string;
    edits: { start: number; end: number; text: string }[];
  }[],
  doc: undefined as any,
  open: [] as any[],
}));

vi.mock("vscode", () => {
  class Position {
    constructor(
      public line: number,
      public character: number,
    ) {}
  }
  class Range {
    constructor(
      public start: Position,
      public end: Position,
    ) {}
  }
  class WorkspaceEdit {
    edits: { uri: any; range: Range; text: string }[] = [];
    replace(uri: any, range: Range, text: string) {
      this.edits.push({ uri, range, text });
    }
  }
  return {
    Position,
    Range,
    WorkspaceEdit,
    Uri: { parse: (u: string) => ({ toString: () => u }) },
    workspace: {
      get textDocuments() {
        return state.open;
      },
      fs: { isWritableFileSystem: () => true },
      applyEdit: async (edit: WorkspaceEdit) => {
        const d = state.doc;
        const spans = edit.edits.map((e) => ({
          start: d.offsetAt(e.range.start),
          end: d.offsetAt(e.range.end),
          text: e.text,
        }));
        state.applied.push({ uri: d.uri.toString(), edits: spans });
        // apply from the end so that offsets stay valid, like the editor does
        let text = d.content as string;
        for (const s of [...spans].sort((a, b) => b.start - a.start)) {
          text = text.slice(0, s.start) + s.text + text.slice(s.end);
        }
        d.content = text;
        d.version++;
        return true;
      },
    },
  };
});

import { VsCodeDocumentPort, withoutUnsavedChanges } from "./vscodePort";

function makeDoc(content: string) {
  const doc: any = {
    uri: { toString: () => "file:///w/a.ts" },
    isClosed: false,
    version: 1,
    content,
    getText: () => doc.content,
    offsetAt: (p: { line: number; character: number }) => {
      const lines = (doc.content as string).split("\n");
      let off = 0;
      for (let i = 0; i < p.line; i++) off += lines[i].length + 1;
      return off + p.character;
    },
    positionAt: (offset: number) => {
      const before = (doc.content as string).slice(0, offset).split("\n");
      return {
        line: before.length - 1,
        character: before[before.length - 1].length,
      };
    },
  };
  state.doc = doc;
  return doc;
}

describe("VsCodeDocumentPort + engine", () => {
  beforeEach(() => {
    state.applied = [];
  });

  it("sends only the changed ranges, in one edit, and the document ends up as expected", async () => {
    const big = "x\n".repeat(5000) + "target = 1;\n" + "y\n".repeat(5000);
    const doc = makeDoc(big);
    const at = big.indexOf("1;");
    const proposal = createProposal(big, {
      uri: "file:///w/a.ts",
      version: 1,
      kind: "replace-range",
      changes: [{ start: at, end: at + 1, replacement: "2" }],
    });
    const result = await applyProposal(new VsCodeDocumentPort(doc), proposal, {
      history: new EditHistory(),
    });
    expect(result.status).toBe("applied");
    expect(state.applied).toHaveLength(1);
    expect(state.applied[0].edits).toEqual([
      { start: at, end: at + 1, text: "2" },
    ]);
    expect(doc.content).toBe(big.replace("target = 1;", "target = 2;"));
  });

  it("applies several changes atomically and keeps CRLF", async () => {
    const text = "a\r\nb\r\nc\r\n";
    const doc = makeDoc(text);
    const proposal = createProposal(text, {
      uri: "file:///w/a.ts",
      version: 1,
      kind: "multi",
      changes: [
        { start: 0, end: 1, replacement: "A1\nA2" },
        { start: 6, end: 7, replacement: "C" },
      ],
    });
    await applyProposal(new VsCodeDocumentPort(doc), proposal, {
      history: new EditHistory(),
    });
    expect(state.applied).toHaveLength(1);
    expect(doc.content).toBe("A1\r\nA2\r\nb\r\nC\r\n");
  });

  it("does not call the editor at all when the target changed", async () => {
    const text = "const a = 1;\n";
    const doc = makeDoc(text);
    const proposal = createProposal(text, {
      uri: "file:///w/a.ts",
      version: 1,
      kind: "replace-range",
      changes: [{ start: 10, end: 11, replacement: "2" }],
    });
    doc.content = "const a = 5;\n";
    doc.version = 2;
    const result = await applyProposal(new VsCodeDocumentPort(doc), proposal, {
      history: new EditHistory(),
    });
    expect(result.status).toBe("conflict");
    expect(state.applied).toHaveLength(0);
    expect(doc.content).toBe("const a = 5;\n");
  });
});

describe("which files of an accepted change are saved", () => {
  it("those the user has no unsaved changes in", () => {
    const open = (uri: string, isDirty: boolean) => ({
      uri: { toString: () => uri },
      isDirty,
    });
    state.open = [
      open("file:///typed.ts", true),
      open("file:///clean.ts", false),
    ];
    const modify = (uri: string) => ({
      type: "modify" as const,
      uri,
      base: "",
      changes: [],
    });
    expect(
      withoutUnsavedChanges([
        modify("file:///typed.ts"),
        modify("file:///clean.ts"),
        modify("file:///closed.ts"),
        { type: "rename", uri: "file:///a.ts", to: "file:///b.ts", base: "" },
        { type: "delete", uri: "file:///c.ts", base: "" },
      ]),
    ).toEqual(["file:///clean.ts", "file:///closed.ts", "file:///b.ts"]);
  });
});
