import { beforeEach, describe, expect, it, vi } from "vitest";

const editor = vi.hoisted(() => ({
  cancel: undefined as undefined | (() => void),
  progress: [] as string[],
  open: 0,
  messages: [] as string[],
  answer: undefined as string | undefined,
  commands: [] as string[],
}));
vi.mock("vscode", () => ({
  EventEmitter: class {
    event = () => undefined;
    dispose() {}
  },
  Uri: { from: (o: any) => ({ ...o, toString: () => JSON.stringify(o) }) },
  ViewColumn: { Beside: -2 },
  ProgressLocation: { Notification: 15 },
  TabInputTextDiff: class {},
  commands: {
    executeCommand: async (c: string) => void editor.commands.push(c),
  },
  workspace: {},
  window: {
    tabGroups: { all: [], close: async () => true },
    showInformationMessage: async (m: string) => {
      editor.messages.push(m);
      return editor.answer;
    },
    withProgress: async (o: any, task: any) => {
      editor.progress.push(o.title);
      editor.open++;
      try {
        return await task(
          {},
          { onCancellationRequested: (f: () => void) => (editor.cancel = f) },
        );
      } finally {
        editor.open--;
      }
    },
  },
}));

import { decisions } from "./decisions";
import { confirmFiles, PreviewContentProvider } from "./preview";

const uri = (path: string) => ({ path, toString: () => path }) as any;
const files = [
  { uri: uri("/a.ts"), type: "modify" as const, before: "1", after: "2" },
  { uri: uri("/b.ts"), type: "create" as const, before: "", after: "2" },
];
const told: [string, boolean][] = [];
let chat: "asked" | "gone" | "nobody";
const ask = (id?: string) =>
  confirmFiles(new PreviewContentProvider(), "Apply patch", files, id);
const waits = () => vi.waitFor(() => expect(editor.open).toBe(1));

beforeEach(() => {
  Object.assign(editor, {
    cancel: undefined,
    progress: [],
    open: 0,
    messages: [],
    answer: undefined,
    commands: [],
  });
  told.length = 0;
  chat = "asked";
  decisions.notify = async (id, waiting) => {
    told.push([id, waiting]);
    return chat;
  };
});

describe("a change of the agent over several files", () => {
  it.each([true, false])("the answer of the chat counts: %s", async (yes) => {
    const answer = ask("c1");
    await waits();
    expect(editor.progress[0]).toMatch(
      /2 files \(1 changed, 1 new\).*in the chat/,
    );
    expect(editor.messages).toEqual([]);
    expect(decisions.decide("c1", yes)).toBe(true);
    expect(await answer).toBe(yes);
    expect(editor.open).toBe(0); // no question is left on the screen
    expect(told.at(-1)).toEqual(["c1", false]);
  });

  it("one answer: the second click, and one for another call, find nothing", async () => {
    const answer = ask("c1");
    await waits();
    expect(decisions.decide("c2", true)).toBe(false);
    decisions.decide("c1", false);
    expect(decisions.decide("c1", true)).toBe(false);
    expect(await answer).toBe(false);
  });

  it("cancelled at the notification is a no", async () => {
    const answer = ask("c1");
    await waits();
    editor.cancel!();
    expect(await answer).toBe(false);
    expect(decisions.decide("c1", true)).toBe(false);
  });

  it("the diff can be shown again", async () => {
    const answer = ask("c1");
    await waits();
    decisions.review("c1");
    expect(editor.commands).toEqual(["vscode.changes", "vscode.changes"]);
    decisions.decide("c1", false);
    await answer;
  });

  it("a call that was stopped is not asked for, it is a no", async () => {
    chat = "gone";
    expect(await ask("c1")).toBe(false);
    expect(editor.messages).toEqual([]);
  });

  it("no chat that answers, or no change of the agent: the notification asks, as before", async () => {
    chat = "nobody";
    editor.answer = "Apply";
    expect(await ask("c1")).toBe(true);
    expect(await ask()).toBe(true);
    expect(editor.messages).toHaveLength(2);
    expect(editor.progress).toEqual([]);
  });

  it("the shortcut decides the only one that waits", async () => {
    expect(decisions.decideOnly(true)).toBe(false);
    const answer = ask("c1");
    await waits();
    expect(decisions.decideOnly(true)).toBe(true);
    expect(await answer).toBe(true);
  });
});
