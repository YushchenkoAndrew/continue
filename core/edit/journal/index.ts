/** The task journal of this extension host (core and the extension share the process). */
import * as path from "path";

import { isSecurityConcern } from "../../indexing/ignore";
import { getContinueGlobalPath } from "../../util/paths";

import { DEFAULT_RETENTION, Retention, TaskJournal } from "./store";

let journal: TaskJournal | undefined;
let retention: () => Retention = () => DEFAULT_RETENTION;

export function setTaskRetention(read: () => Partial<Retention>) {
  retention = () => ({ ...DEFAULT_RETENTION, ...read() });
}

export function getTaskJournal(): TaskJournal {
  journal ??= new TaskJournal(
    path.join(getContinueGlobalPath(), "task-history"),
    { isSensitive: isSecurityConcern, retention: () => retention() },
  );
  return journal;
}

/** Tests point the journal at a temporary folder. */
export function setTaskJournal(next: TaskJournal | undefined) {
  journal = next;
}
