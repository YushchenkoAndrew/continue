import { describe, expect, it } from "vitest";

import { DocumentPort, applyProposal, revertEntry } from "./engine";
import { EditHistory } from "./history";
import { ResolvedChange, applyResolved, createProposal } from "./proposal";

class FakeDoc implements DocumentPort {
  uri = "file:///doc.ts";
  v = 1;
  writable = true;
  undoStack: string[] = [];
  constructor(public content: string) {}
  text() {
    return this.content;
  }
  version() {
    return this.v;
  }
  isWritable() {
    return this.writable;
  }
  async apply(changes: ResolvedChange[]) {
    this.undoStack.push(this.content);
    this.content = applyResolved(this.content, changes);
    this.v++;
    return true;
  }
  /** a user edit */
  type(at: number, text: string, del = 0) {
    this.content =
      this.content.slice(0, at) + text + this.content.slice(at + del);
    this.v++;
  }
}

const mk = (
  doc: FakeDoc,
  specs: { start: number; end: number; replacement: string }[],
  desc = "test",
) =>
  createProposal(doc.text(), {
    uri: doc.uri,
    version: doc.version(),
    kind: "multi",
    description: desc,
    changes: specs,
  });

describe("applyProposal", () => {
  it("applies in one step and records history", async () => {
    const doc = new FakeDoc("let a = 1;\nlet b = 2;\n");
    const history = new EditHistory();
    const r = await applyProposal(
      doc,
      mk(doc, [
        { start: 8, end: 9, replacement: "10" },
        { start: 19, end: 20, replacement: "20" },
      ]),
      { history },
    );
    expect(r.status).toBe("applied");
    expect(doc.content).toBe("let a = 10;\nlet b = 20;\n");
    expect(doc.undoStack.length).toBe(1);
    expect(r.status === "applied" && r.verified).toBe(true);
    expect(history.list()[0]).toMatchObject({
      status: "applied",
      description: "test",
    });
    expect(history.list()[0].changes.map((c) => c.line)).toEqual([0, 1]);
  });

  it("does not touch the document when the user declines the preview", async () => {
    const doc = new FakeDoc("abc");
    const history = new EditHistory();
    let sawBefore = "";
    const r = await applyProposal(
      doc,
      mk(doc, [{ start: 0, end: 1, replacement: "X" }]),
      {
        history,
        confirm: async (p) => {
          sawBefore = doc.content;
          expect(p.after).toBe("Xbc");
          return false;
        },
      },
    );
    expect(r.status).toBe("cancelled");
    expect(sawBefore).toBe("abc");
    expect(doc.content).toBe("abc");
    expect(doc.v).toBe(1);
    expect(history.list()[0].status).toBe("rejected");
  });

  it("re-checks after the preview: far-away edit is fine, an edit to the target text is a conflict", async () => {
    const base = "alpha line\nbeta line\ngamma line\n";
    const far = new FakeDoc(base);
    const rFar = await applyProposal(
      far,
      mk(far, [{ start: 11, end: 15, replacement: "BETA" }]),
      {
        history: new EditHistory(),
        confirm: async () => {
          far.type(0, "// top\n");
          return true;
        },
      },
    );
    expect(rFar.status).toBe("applied");
    expect(far.content).toBe("// top\nalpha line\nBETA line\ngamma line\n");
    expect(rFar.status === "applied" && rFar.reanchored).toBe(true);

    const near = new FakeDoc(base);
    const history = new EditHistory();
    const rNear = await applyProposal(
      near,
      mk(near, [{ start: 11, end: 15, replacement: "BETA" }]),
      {
        history,
        confirm: async () => {
          near.type(11, "BETTER", 4);
          return true;
        },
      },
    );
    expect(rNear).toMatchObject({ status: "conflict", stage: "after-preview" });
    expect(near.content).toBe("alpha line\nBETTER line\ngamma line\n");
    expect(history.list()[0].status).toBe("conflict");
  });

  it("is a conflict when the cancelled stream's target changed before applying; read-only fails", async () => {
    const doc = new FakeDoc("function f() { return 1; }\n");
    const p = mk(doc, [
      { start: 0, end: 26, replacement: "function f() { return 2; }" },
    ]);
    doc.type(22, "9", 1);
    expect(
      (await applyProposal(doc, p, { history: new EditHistory() })).status,
    ).toBe("conflict");
    const ro = new FakeDoc("x");
    ro.writable = false;
    expect(
      await applyProposal(
        ro,
        mk(ro, [{ start: 0, end: 1, replacement: "y" }]),
        { history: new EditHistory() },
      ),
    ).toMatchObject({ status: "failed", why: "read-only" });
  });

  it("applying the same proposal twice does not duplicate the insertion", async () => {
    const doc = new FakeDoc("import a;\n\nconst x = 1;\n");
    const history = new EditHistory();
    const p = mk(doc, [{ start: 9, end: 9, replacement: "\nimport b;" }]);
    expect((await applyProposal(doc, p, { history })).status).toBe("applied");
    const second = await applyProposal(doc, p, { history });
    expect(["noop", "conflict"]).toContain(second.status);
    expect(doc.content.match(/import b;/g)?.length).toBe(1);
  });

  it("works with CRLF and tab documents", async () => {
    const doc = new FakeDoc("if (x) {\r\n\treturn 1;\r\n}\r\n");
    const r = await applyProposal(
      doc,
      mk(doc, [{ start: 10, end: 20, replacement: "\treturn 2;\n\tlog();" }]),
      { history: new EditHistory() },
    );
    expect(r.status).toBe("applied");
    expect(doc.content).toBe("if (x) {\r\n\treturn 2;\r\n\tlog();\r\n}\r\n");
  });
});

describe("revertEntry", () => {
  it("reverts an applied edit even after edits elsewhere", async () => {
    const doc = new FakeDoc("one\ntwo\nthree\nfour\n");
    const history = new EditHistory();
    const r = await applyProposal(
      doc,
      mk(doc, [{ start: 4, end: 7, replacement: "TWO!" }]),
      { history },
    );
    expect(r.status).toBe("applied");
    doc.type(0, "zero\n");
    const id = history.list()[0].id;
    const rv = await revertEntry(doc, id, { history });
    expect(rv.status).toBe("applied");
    expect(doc.content).toBe("zero\none\ntwo\nthree\nfour\n");
    expect(history.get(id)!.status).toBe("reverted");
    expect((await revertEntry(doc, id, { history })).status).toBe(
      "not-revertable",
    );
  });
  it("refuses to revert text that was edited since", async () => {
    const doc = new FakeDoc("one two three\n");
    const history = new EditHistory();
    await applyProposal(
      doc,
      mk(doc, [{ start: 4, end: 7, replacement: "TWO" }]),
      { history },
    );
    doc.type(4, "2", 3);
    const rv = await revertEntry(doc, history.list()[0].id, { history });
    expect(rv.status).toBe("conflict");
    expect(doc.content).toBe("one 2 three\n");
  });
  it("reverts an insertion and a deletion", async () => {
    const doc = new FakeDoc("a\nb\nc\n");
    const history = new EditHistory();
    await applyProposal(
      doc,
      mk(doc, [{ start: 2, end: 2, replacement: "inserted line\n" }]),
      { history },
    );
    await applyProposal(
      doc,
      mk(doc, [
        {
          start: doc.content.indexOf("c"),
          end: doc.content.indexOf("c") + 2,
          replacement: "",
        },
      ]),
      { history },
    );
    expect(doc.content).toBe("a\ninserted line\nb\n");
    const [del, ins] = history.list();
    expect((await revertEntry(doc, del.id, { history })).status).toBe(
      "applied",
    );
    expect(doc.content).toBe("a\ninserted line\nb\nc\n");
    expect((await revertEntry(doc, ins.id, { history })).status).toBe(
      "applied",
    );
    expect(doc.content).toBe("a\nb\nc\n");
  });
});
