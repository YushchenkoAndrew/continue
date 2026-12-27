import { describe, expect, it } from "vitest";

import {
  postprocessCompletion,
  postprocessCompletionDetailed,
  removeRepeatedLinePrefix,
  stripSpecialTokens,
} from "./index";

// a model without per-model clean-up rules, so that only the generic steps are exercised
const llm: any = { model: "some-fim-model" };
const run = (completion: string, prefix = "const x = ", suffix = "\n") =>
  postprocessCompletionDetailed({ completion, llm, prefix, suffix });

describe("stripSpecialTokens", () => {
  it("cuts the text at the first control token", () => {
    expect(stripSpecialTokens("foo(a, b)<|endoftext|>garbage")).toBe(
      "foo(a, b)",
    );
    expect(stripSpecialTokens("x = 1<|fim_middle|>y")).toBe("x = 1");
    expect(stripSpecialTokens("x = 1\n<file_sep>other.ts")).toBe("x = 1\n");
  });
  it("leaves ordinary code, including angle brackets and pipes, alone", () => {
    const code = "a < b && c | d || x<T>(y) // <|not a token";
    expect(stripSpecialTokens(code)).toBe(code);
  });
});

describe("removeRepeatedLinePrefix", () => {
  it("removes a restated current line", () => {
    expect(
      removeRepeatedLinePrefix(
        "  const total = items.length;",
        "  const total = ",
      ),
    ).toBe("items.length;");
  });
  it("does not touch short or coincidental starts", () => {
    expect(removeRepeatedLinePrefix("return x;", "ret")).toBe("return x;");
    expect(removeRepeatedLinePrefix("  foo", "  ")).toBe("  foo");
    expect(removeRepeatedLinePrefix("a = 1", "a = ")).toBe("a = 1");
  });
});

describe("postprocessCompletionDetailed", () => {
  it("names the reason for a discarded completion", () => {
    expect(run("").discarded).toBe("blank");
    expect(run("   \n  ", "x").discarded).toBe("blank");
    expect(run("<|endoftext|>").discarded).toBe("blank");
    const rep = Array(10).fill("  console.log(value);").join("\n");
    expect(run(rep).discarded).toBe("extreme-repetition");
    expect(run("const x = 1;", "const x = 1;\n").discarded).toBe(
      "repeats-line-above",
    );
  });

  it("reports what it cleaned up", () => {
    const r = run("```ts\nfoo();\n```<|im_end|>");
    expect(r.completion).toBe("foo();");
    expect(r.changes).toEqual(
      expect.arrayContaining(["special-token", "code-fence"]),
    );
  });

  it("keeps the completion unchanged when nothing needs cleaning", () => {
    const r = run("items.map((i) => i.id);\n");
    expect(r.completion).toBe("items.map((i) => i.id);\n");
    expect(r.changes).toEqual([]);
  });

  it("does not remove braces, semicolons or whitespace that merely look redundant", () => {
    expect(run("a;;", "x = ").completion).toBe("a;;");
    expect(run("{\n  a\n}", "if (x) ").completion).toBe("{\n  a\n}");
    expect(run("  foo()  ", "x =").completion).toBe("  foo()  ");
  });

  it("is what postprocessCompletion returns", () => {
    expect(
      postprocessCompletion({
        completion: "a + b",
        llm,
        prefix: "x = ",
        suffix: "\n",
      }),
    ).toBe("a + b");
    expect(
      postprocessCompletion({
        completion: "  ",
        llm,
        prefix: "x = ",
        suffix: "\n",
      }),
    ).toBeUndefined();
  });
});
