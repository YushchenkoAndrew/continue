import { APPLY_CONFLICT } from "core/edit/constants";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Several edits in one answer of the model reach the editor at the same moment. ApplyManager, the
 * diff manager and handler and processDiff are real. The editor is a stand-in with what matters of
 * the real one: things take a moment, one editor is active, and the object of an editor that was
 * left behind does not take edits any more.
 */
const vs = vi.hoisted(() => {
  class Position {
    constructor(
      public line: number,
      public character: number,
    ) {}
    translate(lines = 0, characters = 0) {
      return new Position(this.line + lines, this.character + characters);
    }
  }
  class Range {
    start: Position;
    end: Position;
    constructor(a: any, b: any, c?: number, d?: number) {
      this.start = typeof a === "number" ? new Position(a, b) : a;
      this.end = typeof a === "number" ? new Position(c!, d!) : b;
    }
    with(start?: Position, end?: Position) {
      return new Range(start ?? this.start, end ?? this.end);
    }
  }
  const later = (ms = 3) => new Promise<void>((r) => setTimeout(r, ms));
  class Document {
    version = 1;
    uri: { toString: () => string };
    constructor(
      uri: string,
      private text: string,
    ) {
      this.uri = { toString: () => uri };
    }
    getText(range?: Range) {
      if (!range) return this.text;
      return this.text.slice(this.offset(range.start), this.offset(range.end));
    }
    get lineCount() {
      return this.text.split("\n").length;
    }
    lineAt(n: number) {
      return { text: this.text.split("\n")[n] };
    }
    offset(p: Position) {
      const lines = this.text.split("\n");
      if (p.line >= lines.length) return this.text.length;
      const before = lines
        .slice(0, p.line)
        .reduce((n, l) => n + l.length + 1, 0);
      return before + Math.min(p.character, lines[p.line].length);
    }
    change(edits: { range: Range; text: string }[]) {
      const at = edits
        .map((e) => ({
          from: this.offset(e.range.start),
          to: this.offset(e.range.end),
          text: e.text,
        }))
        .sort((a, b) => b.from - a.from);
      for (const e of at)
        this.text = this.text.slice(0, e.from) + e.text + this.text.slice(e.to);
      this.version++;
    }
  }
  const state = {
    documents: new Map<string, Document>(),
    active: undefined as any,
    /** Edits the editor refuses from now on. */
    refuse: 0,
  };
  class Editor {
    selection = new Range(0, 0, 0, 0);
    gone = false;
    constructor(public document: Document) {}
    async edit(build: (b: any) => void) {
      const edits: { range: Range; text: string }[] = [];
      build({
        replace: (range: Range, text: string) => edits.push({ range, text }),
        delete: (range: Range) => edits.push({ range, text: "" }),
        insert: (p: Position, text: string) =>
          edits.push({ range: new Range(p, p), text }),
      });
      const { version } = this.document;
      await later();
      if (this.gone) throw new Error("TextEditor#edit not possible");
      if (state.refuse > 0) {
        state.refuse--;
        return false;
      }
      if (this.document.version !== version) return false;
      this.document.change(edits);
      return true;
    }
    setDecorations() {}
    revealRange() {}
  }
  const show = async (uri: string) => {
    await later();
    if (state.active?.document.uri.toString() !== uri) {
      if (state.active) state.active.gone = true;
      state.active = new Editor(state.documents.get(uri)!);
    }
    return state.active;
  };
  class WorkspaceEdit {
    edits: { uri: any; range: Range; text: string }[] = [];
    replace(uri: any, range: Range, text: string) {
      this.edits.push({ uri, range, text });
    }
  }
  return { Position, Range, Document, state, show, later, WorkspaceEdit };
});

const settings = vi.hoisted(() => ({ autoSave: "off" }));

vi.mock("vscode", () => {
  const nothing = () => ({ dispose() {} });
  return {
    Position: vs.Position,
    Range: vs.Range,
    Selection: class {},
    WorkspaceEdit: vs.WorkspaceEdit,
    DecorationRangeBehavior: {},
    TextEditorRevealType: {},
    Uri: { parse: (u: string) => ({ toString: () => u }) },
    commands: { executeCommand: async () => {} },
    window: {
      get activeTextEditor() {
        return vs.state.active;
      },
      get visibleTextEditors() {
        return vs.state.active ? [vs.state.active] : [];
      },
      showTextDocument: (d: any) => vs.show((d.uri ?? d).toString()),
      createTextEditorDecorationType: nothing,
      onDidChangeActiveTextEditor: nothing,
      showErrorMessage: async () => {},
      showWarningMessage: async () => {},
    },
    workspace: {
      getConfiguration: () => ({ get: () => settings.autoSave }),
      get textDocuments() {
        return [...vs.state.documents.values()];
      },
      openTextDocument: async (u: any) => vs.state.documents.get(u.toString()),
      onDidChangeTextDocument: nothing,
      applyEdit: async (e: any) => {
        for (const x of e.edits)
          vs.state.documents
            .get(x.uri.toString())!
            .change([{ range: x.range, text: x.text }]);
        return true;
      },
    },
  };
});
vi.mock("core/edit/lazy/applyCodeBlock", () => ({ applyCodeBlock: vi.fn() }));
vi.mock("../editEngine/EditEngineService", () => ({ getEditEngine: vi.fn() }));
vi.mock("../taskHistory/context", () => ({
  withTask: (_t: unknown, _c: unknown, work: () => unknown) => work(),
  currentChange: () => ({}),
  recordChange: () => {},
}));
vi.mock("../extension/EditOutcomeTracker", () => ({
  editOutcomeTracker: { recordEditOutcome: async () => {} },
}));
vi.mock("core/data/log", () => ({ DataLogger: { getInstance: () => ({}) } }));
vi.mock("../util/errorHandling", () => ({ handleLLMError: async () => false }));

import { applyCodeBlock } from "core/edit/lazy/applyCodeBlock";
import { processDiff } from "../diff/processDiff";
import { VerticalDiffManager } from "../diff/vertical/manager";
import { getEditEngine } from "../editEngine/EditEngineService";
import { ApplyManager } from "./ApplyManager";

const uri = (n: number) => `file:///shop/f${n}.ts`;
const text = (n: number, what: string) =>
  `${Array.from({ length: 30 }, (_, l) => (l % 10 === 4 ? `${what} ${n}.${l}` : `line ${l} of ${n}`)).join("\n")}\n`;
const disk = (n: number) => vs.state.documents.get(uri(n))!.getText();

function setup(count: number, decide: "accept" | "nothing" = "accept") {
  vs.state.active = undefined;
  vs.state.refuse = 0;
  vs.state.documents.clear();
  for (let n = 0; n < count; n++)
    vs.state.documents.set(uri(n), new vs.Document(uri(n), text(n, "old")));
  const ide: any = {
    fileExists: async () => true,
    openFile: (u: string) => vs.show(u),
    readFile: async (u: string) => vs.state.documents.get(u)!.getText(),
    saveFile: () => vs.later(),
  };
  const told: any[] = [];
  const webview: any = {
    request: async (type: string, data: any) => {
      if (type !== "updateApplyState") return;
      told.push(data);
      await vs.later(1);
      // edits that are allowed are accepted as soon as they are drawn, from outside
      if (data.status === "done" && decide === "accept")
        void processDiff(
          "accept",
          { webviewProtocol: webview } as any,
          ide,
          { invoke: () => {} } as any,
          manager,
          data.filepath,
          data.streamId,
        );
    },
  };
  const manager = new VerticalDiffManager(webview, {} as any, ide);
  const config: any = {
    loadConfig: async () => ({
      config: { selectedModelByRole: { chat: { model: "m" } } },
    }),
  };
  const apply = (n: number, id = `s${n}`, more = {}) =>
    new ApplyManager(ide, webview, manager, config).applyToFile({
      streamId: id,
      toolCallId: id,
      filepath: uri(n),
      text: text(n, "new"),
      base: text(n, "old"),
      isSearchAndReplace: true,
      ...more,
    } as any);
  const closed = () =>
    told.filter((t) => t.status === "closed").map((t) => t.streamId);
  return { apply, manager, told, closed };
}

/** Files whose change is decided and saved: the last thing that is told about them. */
const saved = (told: any[]) =>
  told.filter((t) => "autoFormattingDiff" in t).map((t) => t.filepath);

beforeEach(() => {
  vi.restoreAllMocks();
  settings.autoSave = "off";
});

describe("several edits at the same moment", () => {
  it.each([2, 5])("%i files: each gets its own change", async (count) => {
    const { apply, manager, told, closed } = setup(count);
    await Promise.all(Array.from({ length: count }, (_, n) => apply(n)));
    await vi.waitFor(() => {
      for (let n = 0; n < count; n++) {
        expect(disk(n)).toBe(text(n, "new"));
        expect(manager.isReviewPending(uri(n))).toBe(false);
        expect(closed()).toContain(`s${n}`);
      }
    });
    // what is said about a file is about that file
    for (const t of told.filter((x) => x.filepath))
      expect(t.filepath).toBe(uri(Number(t.streamId.slice(1))));
  });

  it("diffs that wait for the user stand next to each other", async () => {
    const { apply, manager } = setup(2, "nothing");
    await Promise.all([apply(0), apply(1)]);
    for (const n of [0, 1]) {
      expect(manager.pendingReview(uri(n))?.streamId).toBe(`s${n}`);
      await manager.clearForfileUri(uri(n), n === 0);
    }
    expect(disk(0)).toBe(text(0, "new"));
    expect(disk(1)).toBe(text(1, "old"));
  });
});

describe("an edit that cannot be written", () => {
  it("is taken once more when the editor was left in between", async () => {
    const { apply, told } = setup(1);
    vs.state.refuse = 1;
    await apply(0);
    await vi.waitFor(() => expect(saved(told)).toContain(uri(0)));
    expect(disk(0)).toBe(text(0, "new"));
  });

  it("leaves the file as it was, unlocked, and says why; the next one works", async () => {
    const { apply, manager, told, closed } = setup(2);
    vs.state.refuse = 2;
    const [first, second] = await Promise.allSettled([apply(0), apply(1)]);
    expect(first).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({
        message: expect.stringMatching(
          new RegExp(`^${APPLY_CONFLICT}.*The file is as it was`),
        ),
      }),
    });
    expect(second.status).toBe("fulfilled");
    expect(disk(0)).toBe(text(0, "old"));
    expect(manager.isReviewPending(uri(0))).toBe(false);
    // nobody has decided about it, so nobody is told that
    expect(closed()).not.toContain("s0");
    await apply(0, "s0-again");
    await vi.waitFor(() =>
      expect(saved(told)).toEqual(expect.arrayContaining([uri(0), uri(1)])),
    );
    expect(disk(0)).toBe(text(0, "new"));
    expect(disk(1)).toBe(text(1, "new"));
  });
});

describe("with auto save", () => {
  /** The edit engine shows the change beside the file; here it answers what the user would. */
  const engine = (status: string, more = {}) => {
    const applyOperations = vi.fn(async (..._: any[]) => ({ status, ...more }));
    vi.mocked(getEditEngine).mockReturnValue({ applyOperations } as any);
    return applyOperations;
  };
  beforeEach(() => (settings.autoSave = "afterDelay"));

  it("a proposal is never put into the file that would be saved", async () => {
    const { apply, manager, told } = setup(1, "nothing");
    const asked = engine("applied");
    await apply(0);
    const [[operation], , options] = asked.mock.calls[0];
    expect(operation).toMatchObject({ type: "modify", base: text(0, "old") });
    expect(options).toEqual({ confirm: true });
    expect(manager.pendingReview(uri(0))).toBeUndefined();
    expect(disk(0)).toBe(text(0, "old")); // writing is the engine's, after the yes
    expect(told).toEqual([
      expect.objectContaining({
        status: "closed",
        streamId: "s0",
        filepath: uri(0),
      }),
    ]);
  });

  it("a no is a rejection, a file that changed is a conflict; both leave the file", async () => {
    const { apply, told } = setup(2, "nothing");
    engine("cancelled");
    await expect(apply(0)).rejects.toThrow("apply-declined");
    engine("conflict", { reason: "changed" });
    await expect(apply(1)).rejects.toThrow(
      /apply-conflict:.*Nothing was changed/,
    );
    expect(told).toEqual([]);
    expect(disk(0)).toBe(text(0, "old"));
  });

  it("an edit that leaves parts out is worked out first", async () => {
    const { apply, manager } = setup(1, "nothing");
    const asked = engine("applied");
    vi.mocked(applyCodeBlock).mockResolvedValue({
      isInstantApply: true,
      diffLinesGenerator: (async function* () {
        for (const line of text(0, "old").trimEnd().split("\n"))
          yield { type: "same", line };
        yield { type: "old", line: "gone" };
        yield { type: "new", line: "// added" };
      })() as any,
    });
    await apply(0, "s0", {
      isSearchAndReplace: false,
      base: undefined,
      text: "// ... existing code ...\n// added",
    });
    const [[{ base, changes }]] = asked.mock.calls[0];
    expect(base).toBe(text(0, "old"));
    expect(changes).toEqual([
      expect.objectContaining({ replacement: "// added\n" }),
    ]);
    expect(manager.pendingReview(uri(0))).toBeUndefined();
    expect(disk(0)).toBe(text(0, "old"));
  });

  it("without it the diff is in the file, as before", async () => {
    settings.autoSave = "off";
    const { apply, manager } = setup(1, "nothing");
    const asked = engine("applied");
    await apply(0);
    expect(asked).not.toHaveBeenCalled();
    expect(manager.pendingReview(uri(0))?.streamId).toBe("s0");
    await manager.clearForfileUri(uri(0), false);
  });
});
