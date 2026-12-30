# Custom tools

A custom tool is one JavaScript file. Put it into a tools folder and the agent can call it like a built-in tool: no rebuild, no restart, no entry in a config.

```
.continue/tools/count_project_files.js      this workspace
~/.continue/tools/convert_case.js           all workspaces
```

1. Create the file, or let Continue do it: **Continue: Create Custom Tool** in the command palette, or `+` under Settings → Tools → Custom Tools.
2. The chat shows the tool, its path and what it asks for. Approve it.
3. Ask for something it can do. The model gets its name, description and parameters with the next request.

Or ask the agent to write one: it drafts the script with tests, you see both before anything is installed ([how that goes](../../capabilities/README.md)). Such a tool is a folder, `count_project_files/index.js` with `tests.json` next to it.

Save the file to load it again; a script of a workspace, or one you installed from a draft, waits for your approval if its code changed. Five complete tools are in [`examples/`](examples); copy one to start from it.

## The file

```js
export default {
  name: "count_project_files",
  description: "Count the files of a project directory",
  parameters: {
    type: "object",
    properties: {
      directory: { type: "string", description: "Directory to look in" },
    },
    required: ["directory"],
  },
  permissions: { read: true },
  timeoutMs: 10000,

  async execute(args, context) {
    const files = await context.listFiles({ directory: args.directory });
    return { directory: args.directory, count: files.length };
  },
};
```

| Field         | Needed | Meaning                                                                 |
| ------------- | ------ | ----------------------------------------------------------------------- |
| `name`        | yes    | A letter first, then letters, digits, `_`, `-`; at most 64 characters   |
| `description` | yes    | The model decides by it. One sentence; it is sent with every request    |
| `parameters`  | no     | JSON Schema of the arguments, see below. Without it the tool takes none |
| `execute`     | yes    | `(args, context) => result`, may be `async`                             |
| `permissions` | no     | What it may do, see below. Without it the tool only sees its arguments  |
| `timeoutMs`   | no     | 1 to 300000, default 10000                                              |
| `version`     | no     | `1.2.0`. Shown in the settings; needed for a draft of the agent         |
| `apiVersion`  | no     | `1`. A file that asks for another version is not loaded                 |
| `metadata`    | no     | Your own data (author, …) ; shown nowhere, checked by nobody            |

Other fields that hold data are an error, so that a typo such as `permission` does not go unnoticed. Functions may be added as helpers (`this.helper()`).

The language is modern JavaScript (ES2023: modules, `async`, classes, regular expressions with lookbehind). It is not Node: there is no `require`, `process`, `fs`, `Buffer`, `setTimeout`, `URL` or npm, and `import` is an error. Everything else comes through `context`.

## Parameters

Supported in a schema: `type` (one of `string`, `number`, `integer`, `boolean`, `object`, `array`, `null`), `description`, `title`, `default`, `examples`, `enum`, `const`, `properties`, `required`, `additionalProperties`, `items`, `minItems`, `maxItems`, `minLength`, `maxLength`, `pattern`, `minimum`, `maximum`; six levels deep.

Anything else (`$ref`, `oneOf`, `anyOf`, lists of types, …) is reported as a load error, because local servers do not turn it into a grammar reliably.

Arguments are checked before the script runs. `"5"` becomes `5` and `"true"` becomes `true` where the schema says so, a `null` for an optional argument counts as left out, defaults are filled in. What is still wrong goes back to the model with the reason, and the script does not run.

## Context

| Member                                        | Permission           |                                                                      |
| --------------------------------------------- | -------------------- | -------------------------------------------------------------------- |
| `workspace`                                   |                      | Path of the workspace folder; also where programs run                |
| `taskId`                                      |                      | Id of the agent's current task, if there is one                      |
| `log(...values)`, `console.log`               |                      | Shown with the last run in the settings, not to the model            |
| `sleep(ms)`                                   |                      |                                                                      |
| `currentFile`                                 | `read`               | Path of the file in the editor, relative to the workspace            |
| `readFile(path, { startLine, endLine })`      | `read`               | Text as the editor has it, unsaved changes included; up to 1 MB      |
| `listFiles({ directory, extensions, limit })` | `read`               | Relative paths, without ignored files; up to 5000                    |
| `fileExists(path)`                            | `read`               |                                                                      |
| `writeFile(path, text)`                       | `write`              | Creates or replaces a file; saved, and in the task history to revert |
| `fetch(url, { method, headers, body })`       | `network: ["host"]`  | `{ status, ok, headers, body }`; an object as body is sent as JSON   |
| `run(program, [arguments])`                   | `run: ["program"]`   | `{ exitCode, stdout, stderr }`; no shell                             |
| `env.NAME`                                    | `env: ["NAME"]`      |                                                                      |
| `callTool(name, args)`                        | `tools: ["git_log"]` | The text a built-in read-only tool returns                           |

All functions but `log` return promises. Paths are relative to the workspace. What fails throws an `Error` you can catch.

There is nothing about the conversation, the system prompt, models, settings or keys in there, and no way to ask for it.

## Result and errors

Return a string, number, boolean, object or array. Strings reach the model as they are, the rest as JSON; nothing or `null` becomes "returned nothing". A result that JSON cannot hold (a function, `NaN`, a `BigInt`, a circular object, a forgotten `await`) is an error that names the place.

Long results are cut to the share of the context window that a file read may take, and the model is told. Better filter in the script.

Throw to report a failure. The model gets `The custom tool x failed: …` with the line, never a result. The same goes for a timeout and for a script that runs out of memory.

## Permissions

```js
permissions: {
  read: true,                            // files of the workspace
  write: true,
  network: ["api.example.com", "*.internal.example", "localhost:8080"],
  run: ["jq"],                           // programs, by name
  env: ["ISSUE_TRACKER_URL"],
  tools: ["git_log", "grep_search"],     // built-in read-only tools
}
```

- Nothing runs before you approved it. The answer is kept in `~/.continue/custom-tools.json`, outside every workspace, so a repository cannot approve its own tools.
- A script that asks for **more** than you approved is held back until you approve that.
- In a workspace, where others can change it, and for tools installed from a draft, the approval is for the code as it was shown: changed code waits for you. Your own scripts in `~/.continue/tools` load as you save them; fewer or the same permissions are not asked about again, and the settings say that the code changed.
- Tools that only read run on their own. Tools with `write`, `network`, `run` or `env` ask before every call, unless you change that under "When to ask". Plan mode offers only tools that read.
- `callTool` follows your tool settings: what is switched off or set to "ask" for the agent is not available to a script either. Custom tools cannot call each other.

What cannot be asked for at all: files outside the workspace (links are followed before checking), files that hold credentials (`.env`, keys, …), writing to `.git` or `.continue`, Continue's own configuration.

### How strong this is

Scripts run in QuickJS, a JavaScript engine compiled to WebAssembly, in a worker thread that exists for one run. The script has no access to Node, so files, network and processes are reachable only through the functions above, which check the approved permissions on the other side. Memory is limited to 64 MB, stack to 512 kB.

This is a restriction of what a script can call, not a sandbox of the operating system: the worker is a thread of the extension host and has its rights. A script is held by the engine having no other functions to offer. A flaw in QuickJS, in WebAssembly or in the checks of `host.ts` would not be caught by a second wall behind it. The tests try the known ways out (`constructor.constructor`, `import`, changed prototypes, links that lead out, redirects, child processes in groups of their own); that is no proof that there are no others.

Limits to know about:

- A program you allow with `run` is an ordinary process with your rights. Allowing `node`, `bash` or `git` allows whatever these can do.
- What such a program starts ends with the run, except a daemon that cuts itself off from its parent (`setsid`, `nohup … &` in a shell you allowed).
- Links are followed when a path is checked. A program running at the same time that swaps a folder for a link between the check and the write is not guarded against.
- `write` includes files that are executed later by others, such as `package.json` scripts.
- Whoever may both `read` and use the `network` can send your source to the servers you allowed.
- An approval says that you have seen the script, not that it is harmless. Read one from somebody else, or from the model, before you approve it.

## Loading, names, conflicts

Folders, first one wins: `~/.continue/tools`, absolute folders from the config, `.continue/tools` of the workspace, relative folders from the config. Sub-folders are included, three levels deep; files that begin with a dot are not.

```yaml
# config.yaml, only if you want other places as well
customTools:
  directories:
    - ~/scripts/agent-tools
    - tools/agent
```

A name can be used once. Built-in and MCP tools keep theirs, then the order above decides; the other script is listed as a name conflict and never replaces the first one silently.

Changes are picked up by a file watcher and checked again before a tool runs. A run that is under way finishes with the version it started with. **Continue: Reload Custom Tools** loads everything again and reports what is broken.

## When something does not work

Settings → Tools → Custom Tools shows for every script its state, the load error, and the time, error and log of the last run. `/report detailed` counts the runs of the current session.

| Message                                              | Meaning                                                     |
| ---------------------------------------------------- | ----------------------------------------------------------- |
| `import is not available`                            | A tool is one file. Copy the function in, or use `run`      |
| `not allowed: the script has no permission for this` | Add the permission it names; you are asked to approve it    |
| `waits for a promise that nothing will ever settle`  | A `new Promise` that is never resolved                      |
| `stopped after 10 s, its time limit`                 | Do less, or raise `timeoutMs`                               |
| `needs the user's approval for this call`            | A built-in tool that asks first; a script cannot ask for it |

## For developers

`manager.ts` finds and loads scripts and turns them into ordinary `Tool`s with a `custom:` address. From there they take the way of every other tool: `config.tools`, the request, `callTool`. `sandbox/` runs one script in one worker, `host.ts` is the other side of `context`, `permissions.ts` and `schema.ts` hold the rules, `trustStore.ts` the answers of the user. `scripts/buildToolSandbox.cjs` bundles the worker.
