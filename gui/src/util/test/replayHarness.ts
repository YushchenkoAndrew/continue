import { ContinueError, ContinueErrorReason } from "core/util/errors";
import { cancelVerification } from "core/tools/implementations/verification";
import { DatabaseManager } from "core/database/manager";
import { DatasetStore } from "core/datasets/store";
import { testResultOf } from "core/tools/verification/testResult";
import { startingPoints } from "core/tools/projectIndex/startingPoints";
import type { ServerSupport } from "core/llm/serverSupport";
import { getTaskJournal } from "core/edit/journal";
import { inspectChanges } from "core/edit/journal/inspect";
import { checkResults, keepResults, loadResult } from "core/util/evidenceStore";
import { cancelCall } from "core/tools/running";
import {
  ChatHistoryItem,
  ChatMessage,
  LLMFullCompletionOptions,
  ModelDescription,
  RuleWithSource,
  Tool,
} from "core";
import { getBaseToolDefinitions, serializeTool } from "core/tools";
import { checkCall, runCall } from "core/tools/approval/boundary";
import { claimPlan, dropPlan } from "core/tools/approval/registry";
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
import { getLanguageForFile } from "core/util/treeSitter";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { vi } from "vitest";

import { forgetCondensed } from "../../redux/util/condense";
import {
  updateHistoryItemAtIndex,
  updateToolCallOutput,
} from "../../redux/slices/sessionSlice";
import { RootState } from "../../redux/store";
import { handleApplyStateUpdate } from "../../redux/thunks/handleApplyStateUpdate";
import { streamNormalInput } from "../../redux/thunks/streamNormalInput";
import { forgetRuntime, peekRuntime } from "../agentRuntime";
import { resetFileKnowledge } from "../staleFileGuard";
import { forgetStatePlaces } from "../statePlace";
import {
  flushTasks,
  initTaskExecution,
  resetTaskExecution,
  taskView,
} from "../taskExecution";
import { Answer, CheckpointServer, createWire } from "./wireModel";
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
  // a test that is cut off goes on in the background and gets in the way of the next one
  vi.setConfig({ testTimeout: 60_000 });
  // the grammars belong to core; in tests they are looked up from the working directory
  vi.spyOn(process, "cwd").mockReturnValue(path.resolve("../core"));
  const repo = path.join(tmp, "shop");
  /** Looked up only under this name of the environment, which long replays change. */
  let loaded: Promise<unknown> | undefined;
  const grammars = () => {
    const env = process.env.NODE_ENV;
    (process.env as any).NODE_ENV = "test";
    loaded ??= getLanguageForFile("grammar.ts");
    return loaded.finally(() => ((process.env as any).NODE_ENV = env));
  };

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
    // the project says how its tests are run
    fs.writeFileSync(
      path.join(repo, "package.json"),
      '{ "name": "shop", "devDependencies": { "jest": "29" } }\n',
    );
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

  /** What the editor gets from ripgrep (-i --heading -C 2, and -n when numbers are asked for). */
  function grep(query: string, max = Infinity, numbered = false): string {
    const re = new RegExp(query, "i");
    const out: string[] = [];
    const walk = (dir: string) => {
      const entries = fs
        .readdirSync(dir, { withFileTypes: true })
        .sort((a, b) => (a.name < b.name ? -1 : 1));
      for (const e of entries) {
        if (e.name.startsWith(".") || e.isSymbolicLink()) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          walk(p);
          continue;
        }
        const lines = fs.readFileSync(p, "utf8").replace(/\n$/, "").split("\n");
        const hits = lines.flatMap((l, i) => (re.test(l) ? [i] : []));
        if (hits.length === 0) continue;
        const shown = new Map<number, boolean>();
        for (const h of hits.slice(0, max))
          for (let i = h - 2; i <= h + 2; i++)
            if (i >= 0 && i < lines.length)
              shown.set(i, shown.get(i) || i === h);
        const block = [`./${path.relative(repo, p)}`];
        let last: number | undefined;
        for (const [i, hit] of [...shown].sort((a, b) => a[0] - b[0])) {
          if (last !== undefined && i > last + 1) block.push("--");
          block.push(
            `${numbered ? `${i + 1}${hit ? ":" : "-"}` : ""}${lines[i]}`,
          );
          last = i;
        }
        out.push(block.join("\n"));
      }
    };
    walk(repo);
    const all = out.join("\n\n");
    const marks = [...`\n${all}`.matchAll(/(\n--|\n\.\/)/g)];
    return marks.length > max ? all.slice(0, marks[max].index) : all;
  }

  const files = (dir: string): string[] =>
    fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith(".") && !e.isSymbolicLink())
      .flatMap((e) =>
        e.isDirectory()
          ? files(path.join(dir, e.name))
          : [path.join(dir, e.name)],
      );
  /** `**`, `*`, `?` and `{a,b}`; a pattern without a folder fits in every folder, as in the editor. */
  const fits = (pattern: string, file: string) => {
    const re = pattern
      .replace(/^\.?\//, "")
      .replace(/\*\*\/|\*\*|\*|\?|\{|\}|,|[.+^$()|[\]\\]/g, (c) => {
        const as: Record<string, string> = {
          "**/": "(?:.*/)?",
          "**": ".*",
          "*": "[^/]*",
          "?": "[^/]",
          "{": "(?:",
          "}": ")",
          ",": "|",
        };
        return as[c] ?? `\\${c}`;
      });
    return new RegExp(`^(?:.*/)?${re}$`).test(file);
  };

  const fsPath = (uri: string) =>
    uri.startsWith("file:") ? fileURLToPath(uri) : uri;
  const secrets = new Map<string, string>();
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
    getOpenFiles: async () => [],
    getCurrentFile: async () =>
      world.openFile
        ? { path: pathToFileURL(world.openFile).toString(), isUntitled: false }
        : undefined,
    getSearchResults: async (q: string, max?: number, numbered?: boolean) =>
      grep(q, max, numbered),
    getFileStats: async (us: string[]) =>
      Object.fromEntries(
        us.map((u) => [
          u,
          { size: 1, lastModified: fs.statSync(fsPath(u)).mtimeMs },
        ]),
      ),
    getProblems: async () => [],
    // as the editor keeps them: apart from everything that is written or sent
    readSecrets: async (keys: string[]) =>
      Object.fromEntries(
        keys.flatMap((k) => (secrets.has(k) ? [[k, secrets.get(k)]] : [])),
      ),
    writeSecrets: async (values: Record<string, string>) =>
      Object.entries(values).forEach(([k, v]) => secrets.set(k, v)),
    listDir: async (u: string) =>
      fs
        .readdirSync(fsPath(u), { withFileTypes: true })
        .map((e) => [
          e.name,
          e.isSymbolicLink() ? 64 : e.isDirectory() ? 2 : 1,
        ]),
    getFileResults: async (pattern: string, max = Infinity) =>
      files(repo)
        .map((p) => path.relative(repo, p))
        .filter((p) => fits(pattern, p))
        .slice(0, max),
    getGitRootPath: async () => repo,
    getBranch: async () => "main",
    getRepoName: async () => undefined,
    getIdeInfo: async () => ({ remoteName: "local" }),
  };

  const world = {
    /** Every tool that really ran in core, in order. */
    executed: [] as Call[],
    /** When each tool began and ended. */
    timeline: [] as ["start" | "end", string, any][],
    delay: undefined as
      ((name: string, args: any) => Promise<void> | void) | undefined,
    pieces: undefined as Answer["pieces"],
    /** Ids the server gives its calls, by their number. */
    callId: undefined as ((n: number) => string) | undefined,
    /** What the test runner prints; a function looks at the repository first. */
    testResult: "Tests: 1 failed, 1 total" as string | (() => string),
    /** The result of a run as core gives it, next to its text. */
    structuredTests: false,
    /** `run_tests` starts the project's own runner instead. */
    realTests: false,
    fail: undefined as ((name: string) => string | undefined) | undefined,
    acceptEdits: true,
    /** What the model thinks before the tool calls of a step. */
    thinking: undefined as ((step: number) => string) | undefined,
    /** Of the model, as in the config. */
    contextLength: 32768,
    /** The server caches as llama.cpp does with Qwen4; otherwise it reports no cache. */
    checkpoints: undefined as CheckpointServer | undefined,
    /** A real server is asked itself. */
    takesNote: undefined as
      ((reasoning: boolean) => Promise<boolean>) | undefined,
    /** What the server says it can do. */
    support: undefined as ServerSupport | undefined,
    /** The extension reads what a task begins with; scripted models have their own first steps. */
    start: false,
    /** `contextBudget` of the config. */
    budget: undefined as Record<string, unknown> | undefined,
    /** The user's rules, part of the system message. */
    rules: [] as RuleWithSource[],
    /** Prompts of the compactions that ran, and what the summariser answers. */
    compactions: [] as string[],
    brief: "GOAL: finish the task. FINDINGS: some files were read.",
    /** The file in the active editor. */
    openFile: undefined as string | undefined,
    /** Tools of the user, next to the built-in ones. */
    customTools: [] as Tool[],
    /** For the tools that look at the web; without it nothing leaves the machine. */
    fetch: undefined as ((url: any, init?: any) => Promise<any>) | undefined,
    /** Tools that are not simply allowed. */
    policies: {} as Record<string, "allowedWithPermission" | "disabled">,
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
      tools.map((t) => [
        t.function.name,
        world.policies[t.function.name] ?? "allowedWithoutPermission",
      ]),
    );
    state.config.config.selectedModelByRole.chat = {
      ...model,
      contextLength: world.contextLength,
    };
    state.config.config.rules = world.rules;
    (state.config.config as any).contextBudget = world.budget;
    const wire = createWire(
      () => world.contextLength,
      undefined,
      () => world.checkpoints,
    );
    const store = createMockStore(state);
    const m = store.mockIdeMessenger;
    m.ide = ide;
    const requests: string[] = [];
    const handlers: Record<string, (d: any) => Promise<any>> = {
      "llm/compileChat": async (d) => wire.compile(d.messages, d.options),
      "llm/takesNoteAfterResults": async (d) =>
        (world.takesNote ?? wire.takesNote)(d.reasoning),
      "llm/serverSupport": async () => world.support,
      "tasks/startingPoints": async (d) =>
        world.start
          ? startingPoints(ide, d.request, d.budget, d.perFile, d.withTests)
          : { files: [], considered: 0 },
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
      "evidence/keep": async (d) =>
        keepResults(ide, d.workspace, d.task, d.results),
      "evidence/check": async (d) => checkResults(ide, d.workspace, d.task),
      "evidence/load": async (d) => loadResult(ide, d.workspace, d.task, d.ref),
      "evidence/version": async (d) => {
        setWorkspaceWatched(true);
        return evidenceVersion(ide, d?.since);
      },
      "tools/call": async ({ toolCall, ledgerId, policies, approval }) => {
        const name = toolCall.function.name;
        const args = JSON.parse(toolCall.function.arguments);
        // the approval is checked as in core also where the run itself is made up
        const madeUp = name === "run_tests" && !world.realTests;
        if (madeUp) {
          const claim = await claimPlan(name, args, ide, toolCall.id, approval);
          if ("ask" in claim) return { contextItems: [], ask: claim.ask };
        }
        world.executed.push([name, args]);
        world.timeline.push(["start", name, args]);
        await world.delay?.(name, args);
        world.timeline.push(["end", name, args]);
        const problem = world.fail?.(name);
        if (problem) return { contextItems: [], errorMessage: problem };
        if (madeUp) {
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
                ...(world.structuredTests && {
                  testResult: testResultOf({
                    command: `npx jest ${args.files}`,
                    cwd: tmp,
                    runner: "jest",
                    exitCode: passed ? 0 : 1,
                    signal: null,
                    startedAt: Date.now() - 1000,
                    finishedAt: Date.now(),
                    stdout: result,
                    stderr: "",
                  }),
                }),
                content: `npx jest ${args.files} → ${passed ? "PASSED" : "FAILED (exit 1)"} in 1.0s\n${result}`,
              },
            ],
          };
        }
        const tool = tools.find((t) => t.function.name === name)!;
        const extras = {
          ide,
          tool,
          ledgerId,
          toolPolicies: policies,
          fetch: (u: any, init: any) => {
            if (!world.fetch) throw new Error("no network in tests");
            return world.fetch(u, init);
          },
          toolCallId: toolCall.id,
          onPartialOutput: (p: any) =>
            store.dispatch(updateToolCallOutput(p) as any),
          config: {
            tools,
            contextBudget: world.budget,
            selectedModelByRole: {
              chat: { contextLength: world.contextLength },
            },
          },
        } as any;
        const result = await runCall(tool, toolCall, extras, approval);
        if ("ask" in result) return result;
        if (!tool.readonly) await toolChangedWorkspace(ide, name, args);
        return result;
      },
      "context/affected": async () => ({ affected: [], importers: 0 }),
      // as core does it: checks and rewrites the arguments of an edit, or refuses it
      "tools/preprocessArgs": async ({ toolName, args, toolCallId }) => {
        const tool = TOOLS.find((t) => t.function.name === toolName);
        try {
          return {
            preprocessedArgs:
              tool && (await checkCall(tool, args, ide, toolCallId)),
          };
        } catch (e) {
          return {
            preprocessedArgs: undefined,
            errorReason:
              e instanceof ContinueError
                ? e.reason
                : ContinueErrorReason.Unknown,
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
      // a handler that throws is an answer with an error, as in the real messenger
      (handlers[type]
        ? handlers[type](data).then((content) => ({
            status: "success",
            done: true,
            content,
          }))
        : original(type as any, data)
      ).catch((e: Error) => ({ status: "error", error: e.message }))) as any;
    const post = m.post.bind(m);
    m.post = ((type: any, data: any) => {
      if (type === "tools/cancel") {
        cancelVerification(data.toolCallId);
        cancelCall(data.toolCallId);
        DatabaseManager.getInstance().cancel(data.toolCallId);
        DatasetStore.getInstance().cancel(data.toolCallId);
        dropPlan(data.toolCallId);
      }
      return post(type, data);
    }) as any;
    initTaskExecution(m);

    /** An edit is decided outside the model step that made it; the loop goes on afterwards. */
    let modelError: unknown;
    async function settled() {
      let quiet = 0;
      // on a busy machine the next step can take a moment to begin
      while (quiet < 8 && !modelError) {
        await new Promise((r) => setTimeout(r, 25));
        const { isStreaming, history } = (store.getState() as RootState)
          .session;
        // a run that waits for an edit goes on when that is decided; a question waits for the user
        const stopped = peekRuntime(sessionId)?.status === "interrupted";
        const waiting =
          !stopped &&
          history
            .findLast((h) => h.toolCallStates?.length)
            ?.toolCallStates?.some(
              (t) =>
                t.status === "calling" &&
                t.toolCall.function.name !== "ask_user",
            );
        quiet = isStreaming || waiting ? 0 : quiet + 1;
      }
    }

    let n = 0;
    async function run(text: string, stream: ModelStream) {
      await grammars();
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
          .map((t) =>
            (t.output ?? [])
              .filter((o) => o.name !== "Result id")
              .map((o) => o.content)
              .join("\n"),
          ),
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
                  pieces: world.pieces,
                  toolCalls: step.map(([name, args]) => ({
                    id: world.callId?.(n++) ?? `${sessionId}-c${n++}`,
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
    secrets.clear();
    world.executed = [];
    world.timeline = [];
    world.delay = undefined;
    world.pieces = undefined;
    world.callId = undefined;
    world.fail = undefined;
    world.fetch = undefined;
    world.acceptEdits = true;
    world.thinking = undefined;
    world.customTools = [];
    world.openFile = undefined;
    world.contextLength = 32768;
    world.budget = undefined;
    world.support = undefined;
    world.start = false;
    world.policies = {};
    world.checkpoints = undefined;
    world.takesNote = undefined;
    forgetStatePlaces();
    world.rules = [];
    world.compactions = [];
    world.brief = "GOAL: finish the task. FINDINGS: some files were read.";
    world.saveEdits = true;
    world.unsaved.clear();
    world.testResult = "Tests: 1 failed, 1 total";
    world.realTests = false;
    restart("one");
    restart("two");
    fs.rmSync(path.join(tmp, "home", "tasks"), {
      recursive: true,
      force: true,
    });
    writeFixture();
  }
  return { repo, git, ide, world, start, restart, reset };
}
