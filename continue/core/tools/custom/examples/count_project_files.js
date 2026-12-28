/** Counts source files. Needs nothing but permission to read. */
export default {
  name: "count_project_files",
  description: "Count the files of a project directory, by extension",
  parameters: {
    type: "object",
    properties: {
      directory: { type: "string", description: "Directory to look in" },
      extensions: {
        type: "array",
        items: { type: "string" },
        description: 'Only these, for example ["ts", "tsx"]',
      },
    },
    required: ["directory"],
  },
  permissions: { read: true },

  async execute(args, context) {
    const files = await context.listFiles({
      directory: args.directory,
      extensions: args.extensions,
    });
    const byExtension = {};
    for (const file of files) {
      const extension = /\.([^./]+)$/.exec(file)?.[1] ?? "(none)";
      byExtension[extension] = (byExtension[extension] ?? 0) + 1;
    }
    return { directory: args.directory, count: files.length, byExtension };
  },
};
