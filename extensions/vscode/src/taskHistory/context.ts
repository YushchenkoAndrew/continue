/**
 * Who a change belongs to. The context follows the asynchronous work of one request, so that
 * requests running at the same time never see each other's task.
 */
import { AsyncLocalStorage } from "async_hooks";

import { getTaskJournal } from "core/edit/journal";
import type { NewOperation } from "core/edit/journal/store";
import type { TaskRef, TaskSource } from "core/edit/journal/types";
import * as vscode from "vscode";

export interface ChangeContext {
  task: TaskRef;
  toolCallId?: string;
  tool?: string;
}

const store = new AsyncLocalStorage<ChangeContext>();
let standalone = 0;

export function withTask<T>(
  task: TaskRef | undefined,
  meta: Omit<ChangeContext, "task">,
  run: () => T,
): T {
  return task ? store.run({ task, ...meta }, run) : run();
}

/** The task of the running request, or a task of its own for an action started by hand. */
export function currentChange(
  description: string,
  source: TaskSource = "command",
): ChangeContext {
  return (
    store.getStore() ?? {
      task: {
        id: `${source}:${Date.now().toString(36)}-${(standalone++).toString(36)}`,
        description,
        source,
      },
    }
  );
}

export function workspaceUris(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.toString());
}

/** The history must never break the edit it describes. */
export function recordChange(
  change: ChangeContext,
  operation: NewOperation,
): string | undefined {
  try {
    return getTaskJournal().record(change.task, workspaceUris(), {
      toolCallId: change.toolCallId,
      tool: change.tool,
      ...operation,
      description: operation.description ?? change.task.description,
    }).id;
  } catch (e) {
    console.warn(
      `Task history could not be written: ${(e as Error).message ?? "unknown error"}`,
    );
  }
}
