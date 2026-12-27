import { taskStatus, TaskSummary } from "core/edit/journal/types";
import { ago, counts, folderName, STATUS_COLOR, TASK_STATUS } from "./labels";

export function TaskList({
  tasks,
  showWorkspace,
  onOpen,
}: {
  tasks: TaskSummary[];
  showWorkspace: boolean;
  onOpen: (taskId: string) => void;
}) {
  return (
    <ul className="m-0 list-none p-0">
      {tasks.map((task) => {
        const status = taskStatus(task);
        return (
          <li key={task.id}>
            <button
              type="button"
              data-testid="task-row"
              className="text-foreground hover:bg-input focus-visible:bg-input flex w-full cursor-pointer flex-col items-start gap-0.5 rounded-md border-none bg-transparent px-2 py-1.5 text-left"
              onClick={() => onOpen(task.id)}
            >
              <span className="line-clamp-2 break-words font-medium">
                {task.description}
              </span>
              <span className="text-description text-xs">
                {ago(task.updatedAt)} · {counts(task)} ·{" "}
                <span className={STATUS_COLOR[status]}>
                  {TASK_STATUS[status]}
                </span>
                {showWorkspace && task.workspaces[0]
                  ? ` · ${folderName(task.workspaces[0])}`
                  : ""}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
