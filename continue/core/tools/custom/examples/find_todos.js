/** Goes through the source files and lists what was left for later, with the place it is at. */
const SOURCE = [
  "js",
  "jsx",
  "ts",
  "tsx",
  "py",
  "go",
  "rs",
  "java",
  "php",
  "rb",
  "lua",
  "nix",
];
const AT_ONCE = 20;

export default {
  name: "find_todos",
  description:
    "List TODO, FIXME and HACK comments of the workspace with file and line",
  parameters: {
    type: "object",
    properties: {
      directory: { type: "string", description: "Where to look", default: "." },
      kind: {
        type: "string",
        enum: ["TODO", "FIXME", "HACK"],
        description: "Only this kind",
      },
      limit: { type: "integer", minimum: 1, maximum: 500, default: 100 },
    },
    required: [],
  },
  permissions: { read: true },
  timeoutMs: 30000,

  async execute(args, context) {
    const files = await context.listFiles({
      directory: args.directory,
      extensions: SOURCE,
    });
    const pattern = new RegExp(
      `(?:#|//|/\\*|\\*|--)\\s*(${args.kind ?? "TODO|FIXME|HACK"})\\b[:\\s]*(.*)`,
    );
    const found = [];
    let skipped = 0;
    for (let i = 0; i < files.length; i += AT_ONCE) {
      await Promise.all(
        files.slice(i, i + AT_ONCE).map(async (file) => {
          let text;
          try {
            text = await context.readFile(file);
          } catch (e) {
            skipped++; // too large, or a file that holds credentials
            context.log(`${file}: ${e.message}`);
            return;
          }
          text.split("\n").forEach((line, n) => {
            const m = pattern.exec(line);
            if (m)
              found.push({ file, line: n + 1, kind: m[1], text: m[2].trim() });
          });
        }),
      );
    }
    found.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
    return {
      total: found.length,
      filesRead: files.length - skipped,
      skipped,
      items: found.slice(0, args.limit),
    };
  },
};
