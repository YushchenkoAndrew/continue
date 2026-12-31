# Skills, tools and workflows the agent can make

| Kind     | What it is                                                        | What it can do on its own                                                |
| -------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Skill    | Text: how something is done here                                  | Nothing. The agent reads it                                              |
| Tool     | One JavaScript file with a schema and permissions                 | What you approved, and nothing else                                      |
| Workflow | A list of steps: tool calls, work for the agent, questions to you | Nothing new. Each step is an ordinary call and asks where that tool asks |

The agent can write and check a draft of each. Installing, changing and removing always asks you, whatever the tool settings say, and the agent has no other way: its edit tools refuse to write into these folders.

```
You:    I count files by hand all the time. Make a tool for that.
Agent:  find_capabilities   guide=tool                    how one is written; is there one already?
        draft_capability    index.js, tests.json          checked, its tests run in the sandbox
        change_capability   action=install                a card with the source, permissions and checks
You:    Approve & Install
Agent:  count_matching_files                              in the very next request
```

This dialogue is run by `capabilities.vitest.ts` ("the example of the README").

Other ways to begin: “Turn what we just did into a reusable skill.” (the agent then gets the steps of the task as the extension recorded them, without source code), “Make a workflow for this”, “Change the skill x so that …”.

## Where things are

```
.continue/skills/<name>/SKILL.md         + references/, examples/      this workspace
.continue/tools/<name>/index.js          + tests.json
.continue/tools/<name>.js                + <name>.tests.json           single files work as before
.continue/workflows/<name>.yaml

~/.continue/skills, tools, workflows     the same, for all workspaces
~/.continue/capability-drafts/           drafts; nothing loads them
~/.continue/capability-store/            every version that was installed, by its content
~/.continue/capabilities.json            what was installed, the history, what you decided and when
~/.continue/custom-tools.json            which scripts may do what
```

`.claude/skills` is read too. If two have the same name, yours in `~/.continue` comes first and the one of the workspace is listed as a conflict: a project cannot replace what is yours.

## Skills

`SKILL.md` begins with a header, which is the manifest; there is no second file that could say something else.

```markdown
---
name: nestjs-e2e-testing
description: How to add or change an e2e test of a NestJS endpoint, with the fixtures the project has
version: 1.0.0
when_to_use: a test has to go through HTTP, guards, pipes and the database
when_not_to_use: a single service or function, where a unit test is enough
keywords: [nestjs, e2e, supertest]
tools: [find_tests, run_tests]
---
```

`name` and `description` are needed, the rest helps to find it. Then: Purpose, Steps, Verification, Pitfalls. At most 12,000 characters; what is long goes into `references/` or `examples/` and is read when it is needed (`read_skill` with `file`).

Requests carry the name and one line of up to 25 skills, never the text. The agent reads one with `read_skill`; that tool asks you first unless you set it to automatic. A task keeps the version of a skill it began with; if there is a newer one, the agent is told and can take it.

What is checked: the header, the size, that files it names exist, that it does not try to override rules, approvals or your instructions, that it holds no secrets and no paths of your machine. A skill is instructions without power: tools ask as they always do, whatever it says.

Complete example: [`examples/skills/nestjs-e2e-testing`](examples/skills/nestjs-e2e-testing).

## Tools

The script, `context`, permissions and limits are described in [`core/tools/custom/README.md`](../tools/custom/README.md). New here are `version` and `tests.json`:

```json
[
  {
    "name": "counts what matches",
    "args": { "pattern": "\\.spec\\.ts$" },
    "files": { "src/a.ts": "", "test/a.spec.ts": "" },
    "expect": { "result": { "count": 1, "first": ["test/a.spec.ts"] } }
  }
]
```

| Field    | Meaning                                                                           |
| -------- | --------------------------------------------------------------------------------- |
| `args`   | What the tool is called with                                                      |
| `files`  | The made-up workspace: path to text                                               |
| `env`    | Made-up environment                                                               |
| `fetch`  | URL to a text or `{ "status", "body" }`                                           |
| `run`    | `"program argument"` to what it prints                                            |
| `tools`  | Built-in tool to the text it returns                                              |
| `expect` | `{ "result" }` equal · `{ "contains" }` text or a list · `{ "error" }` part of it |
| `writes` | Path to the text that has to be written                                           |

At most ten, 5 seconds each. The script runs in the real sandbox; only what is behind `context` is made up. So the tests show that the script does what it says, not that your API answers as the test pretends.

The check also compares the permissions with the code: one that is used but not asked for is an error, one that is asked for but not used is pointed out.

Complete examples: [`count_matching_files`](examples/tools/count_matching_files) (simple), [`find_related_tests`](examples/tools/find_related_tests) (uses the search and outline of the extension instead of reading files itself).

## Workflows

```yaml
name: check-change
description: Shows what was changed, lets the agent review it and runs the tests of a file
version: 1.0.0
inputs:
  test: { description: Test file to run }
steps:
  - { id: status, tool: git_status }
  - { id: diff, tool: git_diff, needs: [] }
  - id: review
    needs: [status, diff]
    do: Review the diff for mistakes. Say what you found.
  - { id: go-on, ask: "Run {{inputs.test}} now?" }
  - id: test
    tool: run_tests
    args: { files: ["{{inputs.test}}"] }
    expect: { tests: passed }
  - id: explain
    when: { step: test, is: failed }
    do: "Explain why the test failed: {{steps.test}}"
```

| Field      | Meaning                                                                                            |
| ---------- | -------------------------------------------------------------------------------------------------- |
| `tool`     | An ordinary call, with `args`                                                                      |
| `do`       | Work for the agent. It reports the result; that is the only time the model is asked                |
| `ask`      | A question to you. If the answer is no, the workflow stops                                         |
| `needs`    | Steps that have to be over first. Without it: the one before. `[]`: none                           |
| `when`     | Only if a step ended so: `{ step, is: ok }`, `{ step, is: failed }` or `{ step, contains }`        |
| `expect`   | `{ contains }`, or the step has failed. A `run_tests` step fails by itself unless the tests passed |
| `optional` | The others go on if it fails                                                                       |

`{{inputs.x}}` and `{{steps.id}}` put in values, `{{steps.id.field}}` a field of a JSON result. In a command, a value is quoted, so it stays one argument.

There is no executor of its own. The chat reads from the conversation which steps are over and makes the next calls, which are checked, asked about, shown, counted and stopped like calls of the model. Up to six that only read run next to each other; everything else runs alone. After Stop, a failure, a closed window or another message from you, `run_workflow` with `resume` goes on where it was; what is done is not done again. A step is tried three times at most. A run keeps the definition it began with. There are no loops, at most 30 steps, and a workflow cannot start another one or change capabilities.

Complete example: [`bug-to-test.yaml`](examples/workflows/bug-to-test.yaml).

## From draft to removal

1. **Draft.** `draft_capability` writes to `~/.continue/capability-drafts`. If there is something of that name, the agent has to say that it is an update.
2. **Check.** At once, without the model: see above. A draft with a mistake cannot be installed; the agent gets the list and sends the corrected files.
3. **Card.** Source or changes, permissions, checks, what is similar. “Review source” opens the file in the editor.
4. **Your answer.** It is for this content, by its hash. If a file changes before you click, nothing is installed. A no is kept: the same content cannot be proposed again.
5. **Install.** Files are written, the script is approved with exactly these permissions, everything is loaded. If that fails, the earlier version is put back. The agent has it with its next request.
6. **Update.** The same way, with the changes and the permissions that are new. Up to ten versions are kept to go back to.
7. **Switch off, go back, remove.** By the agent with your approval, or by you in Settings → Tools. A running call is ended, the permissions are withdrawn, the last version stays in the store.

Changes behind your back: the code of a tool in the workspace, or of one installed this way, runs only as you approved it. After a `git pull` that changes it, the chat asks again. Scripts you write yourself in `~/.continue/tools` load as you save them; they ask again only if they want more permissions.

## Tools for the agent

`find_capabilities` (list, search, show one, how to write one), `draft_capability`, `change_capability`, `run_workflow`, `read_skill`. Together about 3,500 characters in each request. A tool you install adds its own schema; since the list of tools stands at the beginning of the request, a local server processes the conversation again once after installing, switching off or removing a tool. Skills change one line of `read_skill`, with the same effect. Workflows change nothing.

## How strong this is

- Scripts run in an engine without access to Node, files or the network, and what they ask for is checked outside of it. This is **not** a sandbox of the operating system; see “How strong this is” in the [custom tools README](../tools/custom/README.md).
- The checks find mistakes, forgotten permissions, known patterns of secrets and of instructions that try to override rules. They do not prove that a script or a text means well. Read the source before you approve, above all with `write`, `run` and `network`.
- The edit tools refuse the folders above. A terminal command you approve is an ordinary program and can write there. A tool or workflow that appears like this, or comes with a repository, waits for your approval; a skill is active, as skills in a repository always were. It is text without power, but the agent may follow it.

## When something does not work

| You see                                | Meaning                                                                                                      |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| “Not ready” at a draft                 | The line in red says what is wrong. Ask the agent to correct it, or edit the draft and use “Check again”     |
| “it is not what was approved any more” | A file changed between the card and the click. Look at it again                                              |
| “The code of a custom tool changed”    | Read the script, then approve it; or go back to an earlier version in the settings                           |
| “Name conflict”                        | Another one of this name comes first. The line below says which                                              |
| The tests pass, the tool fails         | What is made up in `tests.json` is not what the real thing answers. The settings show the last error and log |
| A workflow waits                       | Say “go on”. The agent calls `run_workflow` with `resume`                                                    |

## For developers

`types.ts` shapes · `skill.ts`, `toolPackage.ts`, `workflow.ts` read and check each kind · `fakeHost.ts` the made-up surroundings · `store.ts` record, versions, drafts, pins · `manager.ts` everything that changes something, in one place · `workflowRun.ts` what comes next in a run, without side effects · `procedure.ts` a finished task as an outline · `guide.ts` what the agent is told, with tested examples. The chat side of workflows is `gui/src/util/workflowSteps.ts`.

## The catalog

`find_capabilities` looks into one catalog: what the built-in tools can do, and your skills, custom tools and workflows.

An entry is an operation, not a tool. Seventy-one tools carry about 130 of them, because each tool in a request costs tokens and an entry of the catalog costs nothing until it is found.

```
Agent:  find_capabilities   query="which commit changed this function"
        → git_trace_change  use git_inspect with what="trace", path, symbol · reads only
Agent:  git_inspect         what=trace path=src/orders.ts symbol=total
```

| Asked for                  | Answer                                                                       |
| -------------------------- | ---------------------------------------------------------------------------- |
| `query="find a free port"` | The entries that fit best, with tool and arguments                           |
| `category="api"`           | All of one subject                                                           |
| `name="trace_feature"`     | One entry in full: when to use it, when not, limits, permissions, an example |
| nothing                    | The subjects                                                                 |

The tools that an answer names with certainty are in the next request; guesses are marked and add nothing. The list of tools only grows during a chat and keeps its order, so the prompt cache of the server breaks once for each addition and not in between.

**To add an operation** to a built-in tool: a value of its `what`, and a line in `OPERATIONS` of `catalog.ts`. For a new tool also a line in `ABOUT` (what it does to the world, whether it asks, its limits). `catalog.vitest.ts` fails if an entry names a tool, an argument or a value that does not exist, if a tool has no entry, or if an entry says something else about permission than the tool does.

**The catalog describes, it does not permit.** Whether a call runs, asks or is refused is decided when it runs, by the policy of the tool and, for changes, by a plan that you approved (`core/tools/approval`). A skill or tool that calls itself harmless gets nothing from that.
