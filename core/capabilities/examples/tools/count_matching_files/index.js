/** Counts files with the approved access to the workspace. */
export default {
  name: "count_matching_files",
  version: "1.0.0",
  description:
    "Counts the files of a folder whose path matches a pattern, and names the first ones",
  parameters: {
    type: "object",
    properties: {
      directory: {
        type: "string",
        description: "Folder in the workspace",
        default: ".",
      },
      pattern: {
        type: "string",
        description:
          "Regular expression for the path, for example \\.spec\\.ts$",
      },
    },
    required: ["pattern"],
  },
  permissions: { read: true },

  async execute(args, context) {
    let wanted;
    try {
      wanted = new RegExp(args.pattern);
    } catch (e) {
      throw new Error(`pattern is not a regular expression: ${e.message}`);
    }
    const files = await context.listFiles({ directory: args.directory });
    const found = files.filter((f) => wanted.test(f));
    return { count: found.length, first: found.slice(0, 10) };
  },
};
