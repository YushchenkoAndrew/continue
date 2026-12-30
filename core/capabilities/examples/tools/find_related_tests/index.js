/**
 * Uses the search and the outline the extension has already, instead of reading files itself: the
 * same ignore rules, limits and checks hold, and nothing but these two tools has to be approved.
 */
export default {
  name: "find_related_tests",
  version: "1.0.0",
  description:
    "Finds test files that mention a class, function or route, with the titles of their tests and line numbers",
  parameters: {
    type: "object",
    properties: {
      symbol: {
        type: "string",
        description: "Class, function or route, for example OrdersController",
      },
      limit: {
        type: "integer",
        description: "Files at most",
        default: 5,
        minimum: 1,
        maximum: 20,
      },
    },
    required: ["symbol"],
  },
  permissions: { tools: ["grep_search", "file_outline"] },
  timeoutMs: 20000,

  async execute(args, context) {
    const text = args.symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const result = await context.callTool("grep_search", { query: text });
    const files = [];
    let file;
    for (const line of result.split("\n")) {
      const path = /^\.\/(.+)$/.exec(line);
      if (path) {
        file = /\.(spec|test|e2e-spec)\.[jt]sx?$/.test(path[1])
          ? { path: path[1], lines: [] }
          : undefined;
        if (file) files.push(file);
        continue;
      }
      const hit = /^(\d+):/.exec(line);
      if (hit && file && file.lines.length < 5) file.lines.push(Number(hit[1]));
    }
    const found = files
      .sort((a, b) => b.lines.length - a.lines.length)
      .slice(0, args.limit);
    for (const f of found) {
      try {
        const outline = await context.callTool("file_outline", {
          filepath: f.path,
        });
        f.tests = outline
          .split("\n")
          .filter((l) => /^\s*\d+-\d+\s+(test|describe|it)\b/.test(l))
          .slice(0, 10)
          .map((l) => l.trim());
      } catch (e) {
        f.note = `no outline: ${e.message}`;
      }
    }
    return { symbol: args.symbol, files: found };
  },
};
