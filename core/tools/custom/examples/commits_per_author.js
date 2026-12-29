/**
 * Who committed how much lately. It does not run git: it asks the built-in git_log tool, which
 * already knows about repositories, limits and safety, and only counts what comes back.
 */
export default {
  name: "commits_per_author",
  description:
    "Count recent commits per author, optionally for one file or directory",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Only commits that touch this path",
      },
      limit: {
        type: "integer",
        description: "How many commits to look at",
        minimum: 1,
        maximum: 100,
        default: 50,
      },
    },
    required: [],
  },
  permissions: { tools: ["git_log", "git_file_history"] },
  timeoutMs: 20000,

  async execute(args, context) {
    const log = args.path
      ? await context.callTool("git_file_history", {
          path: args.path,
          limit: args.limit,
        })
      : await context.callTool("git_log", { limit: args.limit });
    // one commit per line: <hash> <date> <author> | <subject>
    const authors = {};
    let commits = 0;
    for (const line of log.split("\n")) {
      const commit = /^[0-9a-f]{7,40} \S+ (.+?) \| /.exec(line);
      if (!commit) continue;
      commits++;
      authors[commit[1]] = (authors[commit[1]] ?? 0) + 1;
    }
    return {
      commits,
      authors: Object.entries(authors)
        .sort((a, b) => b[1] - a[1])
        .map(([author, count]) => ({ author, count })),
    };
  },
};
