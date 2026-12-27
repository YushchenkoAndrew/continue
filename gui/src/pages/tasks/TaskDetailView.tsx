import {
  OperationRecord,
  RevertReport,
  TaskDetail,
  taskStatus,
} from "core/edit/journal/types";
import { Button } from "../../components/ui";
import {
  ago,
  canRevert,
  counts,
  lineCounts,
  noteText,
  operationLabel,
  STATUS_COLOR,
  TASK_STATUS,
} from "./labels";

export interface TaskActions {
  back: () => void;
  diff: (opId?: string) => void;
  open: (opId: string) => void;
  revert: (opIds?: string[]) => void;
  remove: () => void;
}

function Operation({
  op,
  busy,
  actions,
}: {
  op: OperationRecord;
  busy: boolean;
  actions: TaskActions;
}) {
  const problem =
    !op.revertOf && (op.status === "failed" || op.status === "conflicted");
  const what = op.type === "modify" ? "" : `${op.type} · `;
  return (
    <li
      data-testid="task-operation"
      className="border-command-border border-0 border-b border-solid py-1.5"
    >
      <div className="break-all font-medium">{op.path}</div>
      <div className="text-description text-xs">
        <span className={problem ? "text-error" : undefined}>
          {operationLabel(op)}
        </span>
        {" · "}
        {what}
        {op.description}
        {lineCounts(op) ? ` · ${lineCounts(op)}` : ""}
        {op.internal ? " (agent notes)" : ""}
      </div>
      {op.note && (
        <div className="text-description text-xs italic">
          {noteText(op.note)}
        </div>
      )}
      {op.partial && (
        <div className="text-warning text-xs">
          Some of this change could not be told apart from your own typing and
          is not recorded.
        </div>
      )}
      <div className="flex gap-1">
        <Button
          variant="secondary"
          size="sm"
          onClick={() => actions.diff(op.id)}
        >
          Diff
        </Button>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => actions.open(op.id)}
        >
          Open file
        </Button>
        {canRevert(op) && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => actions.revert([op.id])}
          >
            Revert
          </Button>
        )}
      </div>
    </li>
  );
}

export function TaskDetailView({
  task,
  busy,
  report,
  actions,
}: {
  task: TaskDetail;
  busy: boolean;
  report?: RevertReport;
  actions: TaskActions;
}) {
  const status = taskStatus(task);
  const applied = task.ops.filter(
    (op) => !op.revertOf && !op.internal && op.status === "applied",
  );
  return (
    <div
      className="px-2"
      onKeyDown={(e) => {
        if (e.key === "Escape") actions.back();
      }}
    >
      <Button variant="ghost" size="sm" autoFocus onClick={actions.back}>
        ← All tasks
      </Button>
      <h3 className="my-1 break-words text-base">{task.description}</h3>
      <div className="text-description text-xs">
        <span className={STATUS_COLOR[status]}>{TASK_STATUS[status]}</span> ·{" "}
        {counts(task)} · started {ago(task.createdAt)}
      </div>
      {task.files.length > 0 && (
        <ul className="my-1 list-none p-0 text-xs" aria-label="Files changed">
          {task.files.map((file) => (
            <li key={file} className="break-all">
              {file}
            </li>
          ))}
        </ul>
      )}
      {task.notes.map((note) => (
        <div key={note} className="text-warning text-xs">
          {note}
        </div>
      ))}
      <div className="flex flex-wrap gap-1">
        <Button variant="secondary" size="sm" onClick={() => actions.diff()}>
          Show all changes
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={busy || applied.length === 0}
          onClick={() => actions.revert()}
        >
          {busy ? "Reverting…" : "Revert task"}
        </Button>
        <Button variant="ghost" size="sm" onClick={actions.remove}>
          Delete from history
        </Button>
      </div>
      {report && report.status !== "cancelled" && (
        <div
          role="status"
          className="border-command-border my-1 rounded border border-solid p-2 text-xs"
        >
          <div>{report.message}</div>
          {report.conflicts.map((c) => (
            <div key={c.opId} className="text-warning break-words">
              {c.path}: {c.reason}
            </div>
          ))}
          {report.conflicts.length > 0 && (
            <div>
              To undo these by hand, use Diff on the operation to see the
              original lines, then Open file.
            </div>
          )}
          {report.damaged.map((path) => (
            <div key={path} className="text-error break-all">
              Check this file by hand: {path}
            </div>
          ))}
        </div>
      )}
      <ul className="m-0 list-none p-0">
        {task.ops.map((op) => (
          <Operation key={op.id} op={op} busy={busy} actions={actions} />
        ))}
      </ul>
    </div>
  );
}
