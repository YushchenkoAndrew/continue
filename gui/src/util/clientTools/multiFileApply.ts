import { ApplyToFilePayload, ContextItem } from "core";
import { ContinueError, ContinueErrorReason } from "core/util/errors";
import { v4 as uuid } from "uuid";
import { captureBaseline, refreshAfterAccept } from "../contextRefresh";
import { taskRefOfToolCall } from "../taskRef";
import { noteProposal, watchQuestion } from "../proposedEdits";
import { cancelToolCall } from "../../redux/slices/sessionSlice";
import { ClientToolExtras, ClientToolOutput } from "./callClientTool";

export interface PendingFileApply {
  filepath: string;
  text: string;
  label: string; // human readable summary line, e.g. "src/a.ts (lines 10-14)"
  /** content the new text was computed from; absent for a new file */
  base?: string;
}

interface Queue {
  files: PendingFileApply[];
  index: number;
  done: string[];
}

const queues = new Map<string, Queue>();
const finished = new Map<string, string[]>();

export function toPayload(
  toolCallId: string,
  file: PendingFileApply,
): ApplyToFilePayload & { toolCallId: string } {
  return {
    streamId: uuid(),
    toolCallId,
    filepath: file.filepath,
    text: file.text,
    base: file.base,
    isSearchAndReplace: true,
  };
}

/** Register a multi-file apply; returns the payload for the first file. */
export function startMultiFileApply(
  toolCallId: string,
  files: PendingFileApply[],
) {
  queues.set(toolCallId, { files, index: 0, done: [] });
  finished.delete(toolCallId);
  return toPayload(toolCallId, files[0]);
}

/**
 * Called when one file's diff was accepted. Returns the payload for the next
 * file, or undefined when the whole tool call is complete.
 */
export function nextMultiFileApply(toolCallId: string) {
  const q = queues.get(toolCallId);
  if (!q) return undefined;
  q.done.push(q.files[q.index].label);
  q.index++;
  if (q.index >= q.files.length) {
    queues.delete(toolCallId);
    finished.set(toolCallId, q.done);
    return undefined;
  }
  return toPayload(toolCallId, q.files[q.index]);
}

export function abortMultiFileApply(toolCallId: string) {
  const q = queues.get(toolCallId);
  queues.delete(toolCallId);
  if (q && q.done.length > 0) finished.set(toolCallId, q.done);
}

export function takeMultiFileSummary(toolCallId: string): string[] | undefined {
  const s = finished.get(toolCallId);
  finished.delete(toolCallId);
  return s;
}

/**
 * In VS Code, several files are one transaction: shown together, then applied with a single edit
 * or not at all. Returns undefined where that is not available (the files are then reviewed one
 * after another).
 */
export async function applyAsTransaction(
  toolCallId: string,
  title: string,
  files: PendingFileApply[],
  extras: ClientToolExtras,
): Promise<ClientToolOutput | undefined> {
  if (files.length < 2) return undefined;
  const ide = extras.ideMessenger.ide;
  if ((await ide.getIdeInfo()).ideType !== "vscode") return undefined;

  const state = extras.getState();
  const toolName = state.session.history
    .flatMap((h) => h.toolCallStates ?? [])
    .find((t) => t.toolCallId === toolCallId)?.toolCall.function.name;
  await noteProposal(toolCallId, files, { isWhole: true }, extras);
  // what the editor reports before the edit, to tell new problems from old ones
  for (let i = 0; i < files.length; i++) {
    await captureBaseline(ide, `${toolCallId}-${i}`, files[i].filepath);
  }
  const question = watchQuestion(
    toolCallId,
    extras.getState,
    extras.ideMessenger,
  );
  const response = await extras.ideMessenger
    .request("applyTransaction", {
      title,
      task: taskRefOfToolCall(
        state.session.id,
        state.session.history,
        toolCallId,
      ),
      toolCallId,
      tool: toolName,
      files: files.map((f) => ({
        filepath: f.filepath,
        base: f.base,
        content: f.text,
      })),
      autoAccept:
        !!toolName &&
        state.ui.toolSettings[toolName] === "allowedWithoutPermission",
    })
    .finally(question.over);
  if (response.status === "error") {
    throw new ContinueError(ContinueErrorReason.Unspecified, response.error);
  }
  const result = response.content;
  const note = (name: string, content: string): ContextItem => ({
    name,
    description: title,
    content,
  });

  if (result.status === "declined") {
    // the same as rejecting a diff: the call is cancelled and the turn stops there
    extras.dispatch(cancelToolCall({ toolCallId }));
    return { respondImmediately: false, output: undefined };
  }
  if (result.status === "noop") {
    return {
      respondImmediately: true,
      output: [note("No change", "The files already contain these changes.")],
    };
  }
  if (result.status === "failed") {
    throw new ContinueError(
      ContinueErrorReason.Unspecified,
      result.message ?? "Nothing was changed.",
    );
  }

  const output = [
    note("Edit Success", `Applied:\n${files.map((f) => f.label).join("\n")}`),
  ];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const refresh = await refreshAfterAccept({
      ide,
      ideMessenger: extras.ideMessenger,
      sessionId: state.session.id,
      toolCallId,
      streamId: `${toolCallId}-${i}`,
      filepath: file.filepath,
      before: file.base ?? "",
      after: await ide.readFile(file.filepath),
      final: i === files.length - 1,
    });
    if (refresh) output.push(refresh);
  }
  return { respondImmediately: true, output };
}
