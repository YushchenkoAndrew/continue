/** Task history: what each AI task changed, its diffs, and reverting it. */
import type {
  RevertReport,
  TaskDetail,
  TaskStatus,
  TaskSummary,
} from "core/edit/journal/types";
import { useCallback, useContext, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { PageHeader } from "../../components/PageHeader";
import { Button } from "../../components/ui";
import { IdeMessengerContext } from "../../context/IdeMessenger";
import { useNavigationListener } from "../../hooks/useNavigationListener";
import { useAppSelector } from "../../redux/hooks";
import { getFontSize, isJetBrains } from "../../util";
import { TASK_STATUS } from "./labels";
import { TaskDetailView } from "./TaskDetailView";
import { TaskList } from "./TaskList";

export default function TasksPage() {
  useNavigationListener();
  const navigate = useNavigate();
  const ideMessenger = useContext(IdeMessengerContext);
  const isStreaming = useAppSelector((state) => state.session.isStreaming);

  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<TaskStatus | "">("");
  const [allWorkspaces, setAllWorkspaces] = useState(false);
  const [tasks, setTasks] = useState<TaskSummary[]>();
  const [taskId, setTaskId] = useState<string>();
  const [detail, setDetail] = useState<TaskDetail>();
  const [report, setReport] = useState<RevertReport>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [refreshed, setRefreshed] = useState(0);
  const refresh = useCallback(() => setRefreshed((n) => n + 1), []);

  // edits made while the page was in the background show up when it is looked at again
  useEffect(() => {
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);

  useEffect(() => {
    let current = true;
    void ideMessenger
      .request("taskHistory/list", {
        query: query || undefined,
        status: status || undefined,
        allWorkspaces,
      })
      .then((res) => {
        if (!current) return;
        if (res.status === "success") {
          setTasks(res.content);
          setError(undefined);
        } else {
          setError(res.error);
        }
      });
    return () => {
      current = false;
    };
  }, [query, status, allWorkspaces, refreshed, isStreaming]);

  // the operations of a task are only loaded once it is opened
  useEffect(() => {
    if (!taskId) {
      setDetail(undefined);
      return;
    }
    let current = true;
    void ideMessenger.request("taskHistory/get", { taskId }).then((res) => {
      if (!current || res.status !== "success") return;
      if (res.content) setDetail(res.content);
      else setTaskId(undefined);
    });
    return () => {
      current = false;
    };
  }, [taskId, refreshed, isStreaming]);

  const show = (id: string | undefined) => {
    setReport(undefined);
    setDetail(undefined);
    setTaskId(id);
  };

  const revert = async (opIds?: string[]) => {
    if (!taskId) return;
    setBusy(true);
    setReport(undefined);
    try {
      const res = await ideMessenger.request("taskHistory/revert", {
        taskId,
        opIds,
      });
      if (res.status === "success") setReport(res.content);
      else setError(res.error);
    } finally {
      setBusy(false);
      refresh();
    }
  };

  const remove = async (id?: string) => {
    const res = await ideMessenger.request("taskHistory/clear", { taskId: id });
    if (res.status === "success" && res.content.removed > 0) {
      show(undefined);
      refresh();
    }
  };

  return (
    <div
      className="flex flex-1 flex-col overflow-auto overflow-x-hidden"
      style={{ fontSize: getFontSize() }}
    >
      <PageHeader showBorder onTitleClick={() => navigate("/")} title="Chat" />
      {isJetBrains() ? (
        <div className="m-3">Task history is only available in VS Code.</div>
      ) : (
        <>
          {error && (
            <div role="alert" className="text-error m-2 text-xs">
              {error}
            </div>
          )}
          {taskId ? (
            detail && (
              <TaskDetailView
                task={detail}
                busy={busy}
                report={report}
                actions={{
                  back: () => show(undefined),
                  diff: (opId) =>
                    ideMessenger.post("taskHistory/openDiff", { taskId, opId }),
                  open: (opId) =>
                    ideMessenger.post("taskHistory/openFile", { taskId, opId }),
                  revert: (opIds) => void revert(opIds),
                  remove: () => void remove(taskId),
                }}
              />
            )
          ) : (
            <>
              <div className="flex flex-wrap gap-1 px-2 py-2">
                <input
                  aria-label="Search tasks"
                  placeholder="Search tasks or files"
                  className="bg-input text-foreground min-w-0 flex-1 rounded-md border-none px-2 py-1 text-sm"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                <select
                  aria-label="Filter by status"
                  className="bg-input text-foreground rounded-md border-none py-1 text-xs"
                  value={status}
                  onChange={(e) => setStatus(e.target.value as TaskStatus | "")}
                >
                  <option value="">Any status</option>
                  {Object.entries(TASK_STATUS).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Filter by workspace"
                  className="bg-input text-foreground rounded-md border-none py-1 text-xs"
                  value={allWorkspaces ? "all" : "this"}
                  onChange={(e) => setAllWorkspaces(e.target.value === "all")}
                >
                  <option value="this">This workspace</option>
                  <option value="all">All workspaces</option>
                </select>
              </div>
              <div className="flex-1 px-1">
                {tasks?.length === 0 && (
                  <div className="text-description m-3 text-center">
                    {query || status
                      ? "No task matches."
                      : "No AI changes recorded yet. Files changed by the agent or applied from chat will appear here."}
                  </div>
                )}
                {tasks && (
                  <TaskList
                    tasks={tasks}
                    showWorkspace={allWorkspaces}
                    onOpen={show}
                  />
                )}
              </div>
              <div className="border-command-border flex flex-col items-end border-0 border-t border-solid px-2 py-2">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!tasks?.length}
                  onClick={() => void remove()}
                >
                  Clear task history
                </Button>
                <span className="text-description text-2xs">
                  Stored on this machine in ~/.continue/task-history
                </span>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
