import { describe, expect, it } from "vitest";

import {
  EditorState,
  RequestSnapshot,
  reconcile,
  tails,
} from "./requestSnapshot";

const snap = (over: Partial<RequestSnapshot> = {}): RequestSnapshot => ({
  generation: 5,
  completionId: "c",
  uri: "file:///a.ts",
  version: 10,
  line: 3,
  character: 12,
  hasSelection: false,
  ...tails("const x = foo(", ");\nreturn x;"),
  modelKey: "m1",
  ...over,
});
const now = (over: Partial<EditorState> = {}): EditorState => ({
  uri: "file:///a.ts",
  version: 10,
  line: 3,
  character: 12,
  hasSelection: false,
  ...tails("const x = foo(", ");\nreturn x;"),
  modelKey: "m1",
  ...over,
});

describe("reconcile", () => {
  it("shows a suggestion when nothing changed", () => {
    expect(reconcile(snap(), now(), "a, b", 5)).toEqual({
      action: "show",
      completion: "a, b",
      typedAhead: 0,
      versionChanged: false,
    });
  });

  it("discards an answer once a newer request exists", () => {
    expect(reconcile(snap(), now(), "a", 6)).toEqual({
      action: "discard",
      reason: "newer-request",
    });
  });

  it("discards an answer for another document, selection or model", () => {
    expect(reconcile(snap(), now({ uri: "file:///b.ts" }), "a", 5)).toEqual({
      action: "discard",
      reason: "different-document",
    });
    expect(reconcile(snap(), now({ hasSelection: true }), "a", 5)).toEqual({
      action: "discard",
      reason: "selection-changed",
    });
    expect(reconcile(snap(), now({ modelKey: "m2" }), "a", 5)).toEqual({
      action: "discard",
      reason: "model-or-options-changed",
    });
  });

  it("discards when the cursor moved", () => {
    expect(reconcile(snap(), now({ character: 3 }), "a", 5)).toMatchObject({
      action: "discard",
      reason: "cursor-moved",
    });
  });

  it("keeps a suggestion when text far away changed (version differs, same surroundings)", () => {
    const r = reconcile(snap(), now({ version: 14 }), "a, b", 5);
    expect(r).toEqual({
      action: "show",
      completion: "a, b",
      typedAhead: 0,
      versionChanged: true,
    });
  });

  it("discards when the text right before or after the cursor changed", () => {
    const before = now({
      version: 11,
      ...tails("const y = foo(", ");\nreturn x;"),
    });
    expect(reconcile(snap(), before, "a", 5)).toEqual({
      action: "discard",
      reason: "text-near-cursor-changed",
    });
    const after = now({
      version: 11,
      ...tails("const x = foo(", ")\nreturn x;"),
    });
    expect(reconcile(snap(), after, "a", 5)).toEqual({
      action: "discard",
      reason: "text-near-cursor-changed",
    });
  });

  it("shows only the rest when the user typed the first characters of the suggestion", () => {
    const typed = now({
      version: 12,
      character: 14,
      ...tails("const x = foo(ab", ");\nreturn x;"),
    });
    expect(reconcile(snap(), typed, "abcdef", 5)).toEqual({
      action: "show",
      completion: "cdef",
      typedAhead: 2,
      versionChanged: true,
    });
  });

  it("discards when the typed characters differ from the suggestion", () => {
    const typed = now({
      version: 12,
      character: 14,
      ...tails("const x = foo(zz", ");\nreturn x;"),
    });
    expect(reconcile(snap(), typed, "abcdef", 5)).toEqual({
      action: "discard",
      reason: "typed-text-differs-from-suggestion",
    });
  });

  it("discards when the whole suggestion has already been typed", () => {
    const typed = now({
      version: 12,
      character: 14,
      ...tails("const x = foo(ab", ");\nreturn x;"),
    });
    expect(reconcile(snap(), typed, "ab", 5)).toEqual({
      action: "discard",
      reason: "typed-text-differs-from-suggestion",
    });
  });
});
