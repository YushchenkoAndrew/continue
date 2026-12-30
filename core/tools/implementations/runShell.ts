import iconv from "iconv-lite";
import childProcess from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { ContextItem, ToolExtras } from "../..";
import { ContinueError, ContinueErrorReason } from "../../util/errors";
import {
  isProcessBackgrounded,
  markProcessAsRunning,
  onProcessCancelled,
  removeBackgroundedProcess,
  removeRunningProcess,
} from "../../util/processTerminalStates";
import { shellSteps } from "../approval/shellWords";
import { noteFacts } from "../callFacts";
import { OutputBuffer } from "../verification/outputBuffer";
import {
  endsWithExtension,
  endTree,
  killTree,
} from "../verification/processTree";

/** Runs one shell command and says how it ended. */

const TIMEOUT_MS = 600_000;
/** The output is shown at most this often while the command runs. */
const SHOW_EVERY_MS = 100;
/** So long the streams may stay open once the command itself has ended. */
const LEFT_OPEN_MS = 1500;

const BACKGROUND_NOTE =
  "[Started in the background and NOT finished. The output above is partial and the final output will never be returned to you. Do not analyze or conclude from it. Tell the user the command is still running and ask them to paste the result when it finishes.]";
const TIMEOUT_NOTE =
  "[Timeout: process killed after 10 minutes. The command did NOT finish; this output is incomplete. Do not treat it as a result. Re-run a narrower command or with waitForCompletion:false.]";

/** Pieces of a stream as text: a character can be cut in two between them. */
function decoder(): (data: Buffer | string) => string {
  const utf8 = new StringDecoder("utf8");
  return (data) => {
    if (typeof data === "string") return data;
    if (
      process.platform === "win32" &&
      iconv.decode(data, "utf8").includes("�")
    )
      return iconv.decode(data, "gbk"); // consoles with a Chinese code page
    return utf8.write(data);
  };
}

function shellFor(command: string): { shell: string; args: string[] } {
  return process.platform === "win32"
    ? {
        shell: "powershell.exe",
        args: ["-NoLogo", "-ExecutionPolicy", "Bypass", "-Command", command],
      }
    : // a login shell, for what .bashrc, .zshrc and the like set
      {
        shell: process.env.SHELL || "/bin/bash",
        args: ["-l", "-c", command],
      };
}

const colorEnv = () => ({
  ...process.env,
  FORCE_COLOR: "1",
  COLORTERM: "truecolor",
  TERM: "xterm-256color",
  CLICOLOR: "1",
  CLICOLOR_FORCE: "1",
});

const terminal = (content: string, status: string): ContextItem => ({
  name: "Terminal",
  description: "Terminal command output",
  content,
  status,
});

export function runShell(
  run: { command: string; cwd: string; waitForCompletion: boolean },
  extras: Pick<ToolExtras, "onPartialOutput">,
  toolCallId: string,
): Promise<ContextItem[]> {
  const { command, cwd, waitForCompletion } = run;
  const piped = shellSteps(command)?.at(-1)?.after === "|";
  return new Promise((resolve, reject) => {
    const output = new OutputBuffer();
    const { shell, args } = shellFor(command);
    const child = childProcess.spawn(shell, args, {
      cwd,
      env: colorEnv(),
      // nobody can answer here: what asks for input finds none instead of waiting for it
      stdio: ["ignore", "pipe", "pipe"],
      // a group of its own, so that all of it can be ended (see processTree)
      detached: process.platform !== "win32",
    });
    const over = endsWithExtension(() => {
      if (child.pid !== undefined) killTree(child.pid);
    });
    let cancelled = () => false;
    if (toolCallId && waitForCompletion) {
      markProcessAsRunning(toolCallId, child, extras.onPartialOutput);
      cancelled = onProcessCancelled(toolCallId);
    }

    // ------------------------------------------------------------------ while it runs
    let ended = false;
    let shownAt = 0;
    let waiting: ReturnType<typeof setTimeout> | undefined;
    const show = (status: string) => {
      waiting = undefined;
      shownAt = Date.now();
      extras.onPartialOutput?.({
        toolCallId,
        contextItems: [terminal(output.text(), status)],
      });
    };
    const running = waitForCompletion
      ? ""
      : "Command is running in the background...";
    const listen = (stream: NodeJS.ReadableStream | null) => {
      const text = decoder();
      stream?.on("data", (data: Buffer) => {
        // read on all the same, or what is left running would wait for us
        if (ended || isProcessBackgrounded(toolCallId)) return;
        output.add(text(data));
        const wait = SHOW_EVERY_MS - (Date.now() - shownAt);
        if (wait <= 0) {
          clearTimeout(waiting);
          show(running);
        } else waiting ??= setTimeout(() => show(running), wait);
      });
    };
    listen(child.stdout);
    listen(child.stderr);

    let timedOut = false;
    const timer = waitForCompletion
      ? setTimeout(() => {
          timedOut = true;
          output.add(`\n${TIMEOUT_NOTE}\n`);
          show("Command timed out");
          noteFacts(toolCallId, {
            timedOut: true,
            processesEnded: endTree(child),
          });
        }, TIMEOUT_MS)
      : undefined;

    // ------------------------------------------------------------------ how it ends
    const finish = (
      code: number | null,
      signal: NodeJS.Signals | null,
      open = false,
    ) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      clearTimeout(waiting);
      clearTimeout(leftOpen);
      over();
      if (toolCallId) {
        // the chat has let go of it: nobody waits for the result
        if (isProcessBackgrounded(toolCallId))
          return removeBackgroundedProcess(toolCallId);
        removeRunningProcess(toolCallId);
      }
      const failed = signal
        ? `ended by the signal ${signal}`
        : `failed with exit code ${code}`;
      if (!waitForCompletion)
        return show(
          code === 0
            ? "\nBackground command completed"
            : `\nBackground command ${failed}`,
        );
      const text = output.text();
      if (cancelled())
        return resolve([
          terminal(text, "Command cancelled"),
          note("The command was stopped by the user. It did not finish."),
        ]);
      if (timedOut)
        return resolve([
          terminal(
            text,
            "Command timed out and was killed (output incomplete)",
          ),
        ]);
      resolve([
        terminal(text, code === 0 ? "Command completed" : `Command ${failed}`),
        // the text alone does not tell the model whether it worked
        note(
          [
            signal
              ? `The command was ended by the signal ${signal}, it did not finish.`
              : `exit code ${code}${piped ? " of the last command in the pipe; the ones before it can have failed" : ""}`,
            text.trim() ? "" : "The command printed nothing.",
            output.truncated ? "The output is not complete." : "",
            open
              ? "Something it has started is still running in the background; its further output is not returned."
              : "",
          ]
            .filter(Boolean)
            .join(". "),
        ),
      ]);
    };
    let leftOpen: ReturnType<typeof setTimeout> | undefined;
    // `server &`: the command has ended, and what it left behind keeps the streams open
    child.on("exit", (code, signal) => {
      if (!ended && waitForCompletion)
        leftOpen = setTimeout(() => finish(code, signal, true), LEFT_OPEN_MS);
    });
    child.on("close", (code, signal) => finish(code, signal ?? null));
    child.on("error", (error) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      clearTimeout(waiting);
      over();
      if (toolCallId) {
        removeBackgroundedProcess(toolCallId);
        removeRunningProcess(toolCallId);
      }
      reject(
        new ContinueError(
          ContinueErrorReason.CommandExecutionFailed,
          `The command was not started: ${error.message}`,
        ),
      );
    });

    if (!waitForCompletion) {
      child.unref?.();
      show(running);
      resolve([terminal(`${running}\n${BACKGROUND_NOTE}`, running)]);
    }
  });
}

const note = (text: string): ContextItem => ({
  name: "Exit code",
  description: "How the command ended",
  content: `[${text}]`,
});
