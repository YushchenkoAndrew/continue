import { describe, expect, it } from "vitest";

import { lexRulesFor, matchBrackets, scanBrackets } from "./delimiters";
import { postprocessCompletionDetailed, trimDuplicateClosers } from "./index";

const llm: any = { model: "test-model" };

/** `<|>` marks the cursor. */
function trim(document: string, completion: string, file = "a.ts") {
  const [prefix, suffix] = document.split("<|>");
  return trimDuplicateClosers(completion, suffix, prefix, file);
}

const chars = (text: string, file: string) =>
  scanBrackets(text, lexRulesFor(file))
    .map((b) => b.char)
    .join("");

describe("trimDuplicateClosers: required closers stay", () => {
  // the reproduced defect: the `)` of `int age)` cancelled the constructor's `{`
  it("keeps the closing brace of a C# constructor", () => {
    const completion = `age)
    {
        Name = name;
        Age = age;
    }`;
    const prefix = `using System;

public class Person
{
    public string Name { get; set; }
    public int Age { get; set; }

    public Person(string name, int `;
    const suffix = "\n}";

    expect(trimDuplicateClosers(completion, suffix, prefix, "Person.cs")).toBe(
      completion,
    );
    expect(
      postprocessCompletionDetailed({
        completion,
        prefix,
        suffix,
        llm,
        filepath: "Person.cs",
      }),
    ).toEqual({ completion, changes: [] });
  });

  it("does not let a parenthesis cancel a brace", () => {
    const completion = `value)
    {
        Initialize(
            value
        );
    }`;
    expect(
      trim("class A\n{\n    public Example(int <|>\n}", completion, "a.cs"),
    ).toBe(completion);
  });

  it("keeps an inner block's closer at the same text but another indentation", () => {
    const completion = "work();\n  }";
    expect(trim("function f() {\n  if (x) {\n    <|>\n}", completion)).toBe(
      completion,
    );
  });

  it("keeps the closer when the outer scope is above the prompt window", () => {
    // the suffix closes a function that opened before the window starts
    const completion = "a();\n  }";
    expect(trim("  if (x) {\n    <|>\n}", completion)).toBe(completion);
  });

  it("keeps closers of nested blocks the completion opened", () => {
    const completion = `if (a) {
    for (const x of xs) {
      use(x);
    }
  }`;
    expect(trim("function f() {\n  <|>\n}", completion)).toBe(completion);
  });

  it("keeps the closer when a brace in a string hides the real structure", () => {
    const completion = `const s = "}";
  }`;
    expect(trim("class A {\n  m() {\n    <|>\n}", completion)).toBe(completion);
  });

  it("leaves a lone or single-line completion alone", () => {
    expect(trim("function f() {\n<|>\n}", "}")).toBe("}");
    expect(trim("const a = [\n  <|>\n];", "1, 2")).toBe("1, 2");
  });

  it("does not guess on mismatched or incomplete output", () => {
    const mismatched = "call(a];\n}";
    expect(trim("function f() {\n  <|>\n}", mismatched)).toBe(mismatched);
    const unfinished = "if (a) {\n    call(";
    expect(trim("function f() {\n  <|>\n}", unfinished)).toBe(unfinished);
    const openString = 'log("\n}';
    expect(trim("const t = `\n<|>\n}", openString)).toBe(openString);
  });

  it("never changes the suffix code it compares with", () => {
    // the next line is code, not a closer: nothing is a duplicate
    const completion = "if (a) {\n    b();\n  }";
    expect(trim("function f() {\n  <|>\n  return 1;\n}", completion)).toBe(
      completion,
    );
  });
});

describe("trimDuplicateClosers: real duplicates go", () => {
  it("drops the class brace the file already has", () => {
    expect(
      trim("class A {\n  m() {\n    <|>\n}", "run();\n  }\n}", "a.ts"),
    ).toBe("run();\n  }");
  });

  it("drops several closing lines together", () => {
    const document =
      "namespace N\n{\n    class C\n    {\n        <|>\n    }\n}";
    expect(trim(document, "int x;\n    }\n}", "a.cs")).toBe("int x;");
  });

  it("drops a chained closer such as `});`", () => {
    expect(trim("run(() => {\n  <|>\n});", "one();\n  two();\n});")).toBe(
      "one();\n  two();",
    );
  });

  it("works for an array literal", () => {
    expect(trim("const a = [\n  1,\n  <|>\n];", "2,\n  3,\n];")).toBe(
      "2,\n  3,",
    );
  });

  it("still works when a comment or string holds brackets", () => {
    const document = 'class A {\n  // }\n  s = "{";\n  <|>\n}';
    expect(trim(document, "n = 1; /* { */\n}")).toBe("n = 1; /* { */");
  });
});

describe("scanBrackets ignores text that is not code", () => {
  it.each([
    ["a.ts", "f(\"}{\", '(') // )\n/* ] */ x = /[}]+/g;", "()"],
    ["a.ts", "`a } ${ b({}) } ( ${`}`}`", "({})"],
    ["a.cs", '@"c:\\{ ""}"" " + $"{x}" + """\n}\n""";', ""],
    ["a.rs", "fn f<'a>(x: &'a str) { let c = '}'; }", "(){}"],
    ["a.cpp", "int n = 1'000'000; f('{');", "()"],
    ["a.py", "# )\ns = '''\n}\n'''\nd = {'(': 1}", "{}"],
    ["a.go", "s := `{\n` + f()", "()"],
    ["a.sh", "echo ${#x} # }", "{}"],
  ])("%s %j", (file, text, expected) => {
    expect(chars(text, file)).toBe(expected);
  });

  it("does not let an unterminated string swallow the next lines", () => {
    expect(chars("x = 'it\n{ y }", "a.ts")).toBe("{}");
  });

  it("matches types independently and reports mismatches", () => {
    const m = matchBrackets(scanBrackets("{ (a] }", lexRulesFor("a.ts")));
    expect(m.mismatched.size).toBeGreaterThan(0);
  });
});
