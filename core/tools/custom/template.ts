/** The file a new tool starts from: valid, does something, and shows what there is. */
export function starterScript(name: string): string {
  return `/**
 * A custom tool for Continue. Save the file to load it again.
 * Everything a script can do is described in core/tools/custom/README.md of the extension.
 */
export default {
  name: ${JSON.stringify(name)},
  description: "Counts the files of a directory by extension",
  parameters: {
    type: "object",
    properties: {
      directory: {
        type: "string",
        description: "Directory in the workspace",
        default: ".",
      },
    },
    required: [],
  },
  // read, write: true · network, run, env, tools: [names]. The user approves them once.
  permissions: { read: true },
  timeoutMs: 10000,

  async execute(args, context) {
    const files = await context.listFiles({ directory: args.directory });
    const counts = {};
    for (const file of files) {
      const extension = /\\.[^./]+$/.exec(file)?.[0] ?? "none";
      counts[extension] = (counts[extension] ?? 0) + 1;
    }
    return { directory: args.directory, total: files.length, counts };
  },
};
`;
}
