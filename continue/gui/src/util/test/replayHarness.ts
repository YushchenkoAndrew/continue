import { getTaskJournal } from "core/edit/journal";
import { inspectChanges } from "core/edit/journal/inspect";
import {
  ChatHistoryItem,
  ChatMessage,
  LLMFullCompletionOptions,
  ModelDescription,
  RuleWithSource,
  Tool,
} from "core";
import { getBaseToolDefinitions, serializeTool } from "core/tools";
import { callTool } from "core/tools/callTool";
import { grepSearchTool } from "core/tools/definitions";
import {
  loadTask,
  saveTask,
  unfinishedTasks,
  workspaceIdentity,
} from "core/util/taskStore";
import {
  evidenceVersion,
  setWorkspaceWatched,
  toolChangedWorkspace,
  workspaceChanged,
} from "core/util/workspaceVersion";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { vi } from "vitest";

import { forgetCondensed } from "../../redux/util/condense";
import { updateHistoryItemAtIndex } from "../../redux/slices/sessionSlice";
import { RootState } from "../../redux/store";
import { handleApplyStateUpdate } from "../../redux/thunks/handleApplyStateUpdate";
import { streamNormalInput } from "../../redux/thunks/streamNormalInput";
import { forgetRuntime } from "../agentRuntime";
import { resetFileKnowledge } from "../staleFileGuard";
import {
  flushTasks,
  initTaskExecution,
  resetTaskExecution,
  taskView,
} from "../taskExecution";
import { createWire } from "./wireModel";
import { createMockStore, getEmptyRootState } from "./mockStore";

/**
 * The agent loop with everything real but the model and the editor: tools run in core against a
 * repository on disk, versions come from that repository, tasks are saved to and loaded from disk.
 * The model is a script (`say`) or a real server (`ask`).
 *
 * CONTINUE_GLOBAL_DIR has to point below `tmp` before core is imported (vi.hoisted).
 */

export const SPEC = "src/requests/__tests__/requests.e2e-spec.ts";
export const NEW_SPEC = "src/requests/__tests__/details-format.e2e-spec.ts";
export const SERVICE = "src/requests/requests.service.ts";
export const REQUEST = `SHOP-142 Request details has the wrong output format

GET /requests/:id/details returns the output as a string. Create an e2e test that reproduces this bug.`;

export type Call = [string, Record<string, unknown>];
export type Step = Call[] | string;
export type ModelStream = (
  messages: ChatMessage[],
  options: LLMFullCompletionOptions,
) => AsyncGenerator<ChatMessage[]>;

const TOOLS = [...getBaseToolDefinitions(), grepSearchTool];
let messages = 0;

export function createReplay(tmp: string) {
  // the grammars belong to core; in tests they are looked up from the working directory
  vi.spyOn(process, "cwd").mockReturnValue(path.resolve("../core"));
  const repo = path.join(tmp, "shop");

  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      stdio: "ignore",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: os.devNull,
        GIT_AUTHOR_NAME: "Ann",
        GIT_AUTHOR_EMAIL: "a@x",
        GIT_COMMITTER_NAME: "Ann",
        GIT_COMMITTER_EMAIL: "a@x",
      },
    });

  function writeFixture() {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.mkdirSync(path.join(repo, path.dirname(SPEC)), { recursive: true });
    fs.writeFileSync(
      path.join(repo, SPEC),
      [
        "import { api } from './api';",
        "",
        "suite('Requests module E2E tests', () => {",
        ...Array.from({ length: 60 }, (_, i) => [
          `  check('case ${i}', async () => {`,
          `    expect(await api('/requests/${i}')).toBe(${i});`,
          "  });",
        ]).flat(),
        "});",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(repo, SERVICE),
      "export class RequestsService {\n  details(id: number) {\n    return { output: String(id) };\n  }\n}\n",
    );
    fs.writeFileSync(path.join(repo, "a.ts"), "// filler\n");
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "feat: request details");
  }

  const model: ModelDescription = {
    title: "local",
    provider: "openai",
    underlyingProviderName: "openai",
    model: "qwen",
    capabilities: { tools: true },
    contextLength: 32768,
    apiBase: "http://localhost:11434/v1/",
  };

  /** Ripgrep's output format, from a plain scan. */
  function grep(query: string): string {
    const re = new RegExp(query, "i");
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name.startsWith(".")) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else {
          const hits = fs
            .readFileSync(p, "utf8")
            .split("\n")
            .filter((l) => re.test(l));
          if (hits.length)
            out.push(`./${path.relative(repo, p)}`, ...hits.slice(0, 5));
        }
      }
    };
    walk(repo);
    return out.join("\n");
  }

  const fsPath = (uri: string) =>
    uri.startsWith("file:") ? fileURLToPath(uri) : uri;
  const ide: any = {
    getWorkspaceDirs: async () => [pathToFileURL(repo).toString()],
    fileExists: async (u: string) => fs.existsSync(fsPath(u)),
    readFile: async (u: string) =>
      world.unsaved.get(fsPath(u)) ?? fs.readFileSync(fsPath(u), "utf8"),
    writeFile: async (u: string, text: string) => {
      fs.mkdirSync(path.dirname(fsPath(u)), { recursive: true });
      fs.writeFileSync(fsPath(u), text);
    },
    saveFile: async () => {},
    openFile: async () => {},
    getCurrentFile: async () =>
      world.openFile
        ? { path: pathToFileURL(world.openFile).toString(), isUntitled: false }
        : undefined,
    getSearchResults: async (q: string) => grep(q),
    getFileStats: async (us: string[]) =>
      Object.fromEntries(
        us.map((u) => [
          u,
          { size: 1, lastModified: fs.statSync(fsPath(u)).mtimeMs },
        ]),
      ),
    getProblems: async () => [],
    getIdeInfo: async () => ({ remoteName: "local" }),
  };

  const world = {
    /** Every tool that really ran in core, in order. */
    executed: [] as Call[],
    /** What the test runner prints; a function looks at the repository first. */
    testResult: "Tests: 1 failed, 1 total" as string | (() => string),
    fail: undefined as ((name: string) => string | undefined) | undefined,
    acceptEdits: true,
    /** What the model thinks before the tool calls of a step. */
    thinking: undefined as ((step: number) => string) | undefined,
    /** Of the model, as in the config. */
    contextLength: 32768,
    /** The user's rules, part of the system message. */
    rules: [] as RuleWithSource[],
    /** Prompts of the compactions that ran, and what the summariser answers. */
    compactions: [] as string[],
    brief: "GOAL: finish the task. FINDINGS: some files were read.",
    /** The file in the active editor. */
    openFile: undefined as string | undefined,
    /** Tools of the user, next to the built-in ones. */
    customTools: [] as Tool[],
    /** Accepted edits stay in the editor, as with a file that could not be saved. */
    saveEdits: true,
    unsaved: new Map<string, string>(),
    /** The user saves everything. */
    save() {
      for (const [file, text] of world.unsaved) fs.writeFileSync(file, text);
      world.unsaved.clear();
    },
  };

  function start(sessionId: string, history: ChatHistoryItem[] = []) {
    const state = getEmptyRootState();
    state.session.id = sessionId;
    state.session.mode = "agent";
    state.session.history = history as any;
    const tools = [...TOOLS, ...world.customTools];
    state.config.config.tools = tools.map(serializeTool);
    state.config.config.selectedModelByRole.chat = model;
    state.ui.toolSettings = Object.fromEntries(
      tools.map((t) => [t.function.name, "allowedWithoutPermission"]),
    );
    state.config.config.selectedModelByRole.chat = {
      ...model,
      contextLength: world.contextLength,
    };
    state.config.config.rules = world.rules;
    const wire = createWire(() => world.contextLength);
    const store = createMockStore(state);
    const m = store.mockIdeMessenger;
    m.ide = ide;
    const requests: string[] = [];
    const handlers: Record<string, (d: any) => Promise<any>> = {
      "llm/compileChat": async (d) => wire.compile(d.messages, d.options),
      // the summariser of a compaction: a brief as bad as a small model's
      "llm/complete": async (d) => {
        world.compactions.push(d.prompt);
        return world.brief;
      },
      "tasks/list": async () => {
        const { id, repos } = await workspaceIdentity(ide);
        return { workspace: id, repos, tasks: unfinishedTasks(id) };
      },
      "tasks/load": async (d) => loadTask(d.workspace, d.id),
      "tasks/save": async (d) => saveTask(d.ledger),
      "evidence/version": async (d) => {
        setWorkspaceWatched(true);
        return evidenceVersion(ide, d?.since);
      },
      "tools/call": async ({ toolCall, ledgerId, policies }) => {
        const name = toolCall.function.name;
        const args = JSON.parse(toolCall.function.arguments);
        world.executed.push([name, args]);
        const problem = world.fail?.(name);
        if (problem) return { contextItems: [], errorMessage: problem };
        if (name === "run_tests") {
          const result =
            typeof world.testResult === "string"
              ? world.testResult
              : world.testResult();
          const passed = !/failed/.test(result);
          return {
            contextItems: [
              {
                name: "Verification",
                description: "",
                content: `npx jest ${args.files} → ${passed ? "PASSED" : "FAILED (exit 1)"} in 1.0s\n${result}`,
              },
            ],
          };
        }
        const tool = tools.find((t) => t.function.name === name)!;
        const result = await callTool(tool, toolCall, {
          ide,
          tool,
          ledgerId,
          toolPolicies: policies,
          toolCallId: toolCall.id,
          config: {
            tools,
            selectedModelByRole: { chat: { contextLength: 32768 } },
          },
        } as any);
        if (!tool.readonly) await toolChangedWorkspace(ide, name, args);
        return result;
      },
      "context/affected": async () => ({ affected: [], importers: 0 }),
      // as core does it: checks and rewrites the arguments of an edit, or refuses it
      "tools/preprocessArgs": async ({ toolName, args }) => {
        const tool = TOOLS.find((t) => t.function.name === toolName);
        try {
          return {
            preprocessedArgs: await tool?.preprocessArgs?.(args, { ide }),
          };
        } catch (e) {
          return {
            preprocessedArgs: undefined,
            errorReason: undefined,
            errorMessage: e instanceof Error ? e.message : String(e),
          };
        }
      },
      // the editor: writes the change, and the user accepts (or rejects) it
      "changes/inspect": async (d) => inspectChanges(ide, getTaskJournal(), d),
      applyToFile: async ({ streamId, toolCallId, filepath, text, task }) => {
        const before = await ide.readFile(filepath);
        const accepted = world.acceptEdits;
        if (accepted) {
          world.unsaved.set(fsPath(filepath), text);
          if (world.saveEdits) world.save();
        }
        if (task)
          getTaskJournal().record(task, [pathToFileURL(repo).toString()], {
            type: "modify",
            uri: pathToFileURL(fsPath(filepath)).toString(),
            status: accepted ? "applied" : "rejected",
            before,
            after: text,
            description: "edit",
            toolCallId,
          });
        world.executed.push(["edit", { filepath }]);
        workspaceChanged([pathToFileURL(fsPath(filepath)).toString()]);
        const state = { streamId, toolCallId, filepath };
        setTimeout(() => {
          void store.dispatch(
            handleApplyStateUpdate({
              ...state,
              status: "closed",
              outcome: accepted ? "applied" : "rejected",
              originalFileContent: before,
              fileContent: accepted ? text : before,
            }) as any,
          );
        }, 0);
      },
    };
    const original = m.request.bind(m);
    m.request = (async (type: string, data: any) =>
      handlers[type]
        ? { status: "success", done: true, content: await handlers[type](data) }
        : original(type as any, data).catch((e: Error) => ({
            status: "error",
            error: e.message,
          }))) as any;
    initTaskExecution(m);

    /** An edit is decided outside the model step that made it; the loop goes on afterwards. */
    let modelError: unknown;
    async function settled() {
      let quiet = 0;
      while (quiet < 4 && !modelError) {
        await new Promise((r) => setTimeout(r, 25));
        const { isStreaming, history } = (store.getState() as RootState)
          .session;
        const waiting = history
          .at(-1)
          ?.toolCallStates?.some((t) => t.status === "calling");
        quiet = isStreaming || waiting ? 0 : quiet + 1;
      }
    }

    let n = 0;
    async function run(text: string, stream: ModelStream) {
      const s = store.getState() as RootState;
      store.dispatch({
        type: "session/submitEditorAndInitAtIndex",
        payload: { index: s.session.history.length, editorState: {} },
      });
      const h = (store.getState() as RootState).session.history;
      store.dispatch(
        updateHistoryItemAtIndex({
          index: h.findLastIndex((x) => x.message.role === "user"),
          updates: {
            message: {
              role: "user",
              content: text,
              id: `message-${++messages}`,
            },
            contextItems: [],
          },
        }) as any,
      );
      m.llmStreamChat = vi.fn().mockImplementation(async function* (req: any) {
        try {
          yield* stream(req.messages, req.completionOptions);
        } catch (e) {
          modelError = e;
          throw e;
        }
      });
      modelError = undefined;
      await store.dispatch(streamNormalInput({}) as any);
      await settled();
      if (modelError) throw modelError;
      await flushTasks();
    }
    return {
      store,
      /** The last message of every request, and the whole bodies, as the server got them. */
      requests,
      bodies: wire.bodies,
      session: () => (store.getState() as RootState).session,
      ledger: () => taskView.ledger(sessionId)!,
      outputs: () =>
        (store.getState() as RootState).session.history
          .flatMap((h) => h.toolCallStates ?? [])
          .map((t) => (t.output ?? []).map((o) => o.content).join("\n")),
      /** The user says something and the model takes these steps. */
      async say(
        text: string,
        /** What the model does, or how it decides from the request it is given. */
        steps: Step[] | ((messages: ChatMessage[]) => Step),
      ) {
        let i = 0;
        await run(text, async function* (messages, options) {
          const step =
            (typeof steps === "function" ? steps(messages) : steps[i]) ??
            "Done.";
          i++;
          yield* wire.send(
            messages,
            options,
            typeof step === "string"
              ? { content: step }
              : {
                  thinking: world.thinking?.(i - 1),
                  toolCalls: step.map(([name, args]) => ({
                    id: `${sessionId}-c${n++}`,
                    name,
                    args,
                  })),
                },
          );
          requests.push(String(wire.bodies.at(-1)!.messages.at(-1)!.content));
        });
        return i;
      },
      /** The same with a real model. */
      ask: (text: string, stream: ModelStream) => run(text, stream),
    };
  }
  /** The extension host is gone: only what is on disk is left. */
  function restart(sessionId: string) {
    resetTaskExecution();
    forgetRuntime(sessionId);
    resetFileKnowledge();
    forgetCondensed(sessionId);
  }

  function reset() {
    world.executed = [];
    world.fail = undefined;
    world.acceptEdits = true;
    world.thinking = undefined;
    world.customTools = [];
    world.openFile = undefined;
    world.contextLength = 32768;
    world.rules = [];
    world.compactions = [];
    world.brief = "GOAL: finish the task. FINDINGS: some files were read.";
    world.saveEdits = true;
    world.unsaved.clear();
    world.testResult = "Tests: 1 failed, 1 total";
    restart("one");
    restart("two");
    fs.rmSync(path.join(tmp, "home", "tasks"), {
      recursive: true,
      force: true,
    });
    writeFixture();
  }
  return { repo, git, world, start, restart, reset };
}
