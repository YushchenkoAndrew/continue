import { describe, expect, it } from "vitest";

import {
  FIM_FORMATS,
  getTemplateForModel,
  resolveTemplate,
} from "../AutocompleteTemplate";
import { promptFormatId } from "..";

const tokens = (t: ReturnType<typeof getTemplateForModel>) =>
  typeof t.template === "string" ? t.template : "(function)";

describe("FIM format selection", () => {
  it("uses Qwen's own markers for every Qwen model, not StableCode's", () => {
    for (const m of [
      "qwen2.5-coder-1.5b",
      "Qwen3-Coder-30B-A3B",
      "qwen3.5-9b",
      "qwen3-4b-instruct",
      "Qwen2.5-7B",
    ]) {
      const t = getTemplateForModel(m);
      const out =
        typeof t.template === "function"
          ? t.template("P", "S", "f.ts", "r", "ts", [], [])
          : t.template;
      expect(out, m).toContain("<|fim_prefix|>");
      expect(out, m).not.toContain("<fim_prefix>");
      expect(t.completionOptions?.stop, m).toContain("<|fim_middle|>");
    }
  });

  it("keeps the other families on their formats", () => {
    expect(tokens(getTemplateForModel("codeqwen-7b"))).toContain(
      "<fim_prefix>",
    );
    expect(tokens(getTemplateForModel("starcoder2-3b"))).toContain(
      "<fim_prefix>",
    );
    expect(tokens(getTemplateForModel("some-unknown-model"))).toContain(
      "<fim_prefix>",
    );
    expect(tokens(getTemplateForModel("deepseek-coder-1.3b"))).toContain("fim");
  });

  it("an explicit fimFormat wins over the model name", () => {
    const r = resolveTemplate("qwen3.5-9b", "stable-code");
    expect(r.id).toBe("stable-code");
    expect(r.template).toBe(FIM_FORMATS["stable-code"]);
  });

  it("an unknown fimFormat falls back to the guess and says so", () => {
    const r = resolveTemplate("qwen3.5-9b", "nonsense");
    expect(r.unknownFormat).toBe("nonsense");
    expect(r.id.startsWith("auto:")).toBe(true);
  });

  it("the prompt format id changes with the model family, the preset and a custom template", () => {
    const a = promptFormatId({}, "qwen3.5-9b");
    const b = promptFormatId({ fimFormat: "stable-code" }, "qwen3.5-9b");
    const c = promptFormatId({ template: "{{prefix}}" }, "qwen3.5-9b");
    const d = promptFormatId(
      { template: "{{prefix}}{{suffix}}" },
      "qwen3.5-9b",
    );
    expect(new Set([a, b, c, d]).size).toBe(4);
  });
});
