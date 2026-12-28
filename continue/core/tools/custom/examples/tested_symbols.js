/**
 * Which of these names appear in test files. It uses the built-in grep_search: the user approves
 * that once, and a search the user has switched off stays switched off for this tool, too.
 */
export default {
  name: "tested_symbols",
  description:
    "Tell which of the given function or class names appear in test files, and where",
  parameters: {
    type: "object",
    properties: {
      symbols: {
        type: "array",
        items: { type: "string", pattern: "^[A-Za-z_$][A-Za-z0-9_$]*$" },
        minItems: 1,
        maxItems: 20,
      },
    },
    required: ["symbols"],
  },
  permissions: { tools: ["grep_search"] },
  timeoutMs: 30000,

  async execute({ symbols }, context) {
    const result = {};
    for (const symbol of symbols) {
      const output = await context.callTool("grep_search", { query: symbol });
      // results are grouped under lines like ./src/a.spec.ts
      const files = output.split("\n").filter((l) => l.startsWith("./"));
      result[symbol] = files
        .map((f) => f.slice(2))
        .filter((f) =>
          /(^|[/._-])(test|tests|spec|__tests__)([/._-]|$)/i.test(f),
        );
    }
    return {
      tested: Object.fromEntries(
        Object.entries(result).filter(([, f]) => f.length),
      ),
      untested: symbols.filter((s) => result[s].length === 0),
    };
  },
};
