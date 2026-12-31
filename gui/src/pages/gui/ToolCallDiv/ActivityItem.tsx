import {
  ChatBubbleBottomCenterTextIcon,
  CheckIcon,
  ChevronRightIcon,
  CircleStackIcon,
  ClipboardDocumentListIcon,
  CommandLineIcon,
  DocumentPlusIcon,
  DocumentTextIcon,
  EyeIcon,
  FolderOpenIcon,
  GlobeAltIcon,
  MagnifyingGlassIcon,
  PencilSquareIcon,
  WrenchScrewdriverIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import { Tool, ToolCallState } from "core";
import { ComponentType, ReactNode, SVGProps, useMemo, useState } from "react";
import { ContextItemsPeekItem } from "../../../components/mainInput/belowMainInput/ContextItemsPeek";
import Spinner from "../../../components/gui/Spinner";
import {
  ActivityKind,
  ActivityStatus,
  describeActivity,
} from "../../../util/toolSummary";
import { planOf } from "../../../util/executionPlan";
import { formatElapsed, useToolElapsed } from "../../../util/toolTiming";
import { PlanDetails } from "./ApprovalCard";
import { ToolTruncateHistoryIcon } from "./ToolTruncateHistoryIcon";
import { toolCallStateToContextItems } from "./utils";

type IconType = ComponentType<SVGProps<SVGSVGElement>>;

const KIND_ICON: Record<ActivityKind, IconType> = {
  search: MagnifyingGlassIcon,
  read: DocumentTextIcon,
  edit: PencilSquareIcon,
  create: DocumentPlusIcon,
  web: GlobeAltIcon,
  plan: ClipboardDocumentListIcon,
  run: CommandLineIcon,
  explore: FolderOpenIcon,
  review: EyeIcon,
  ask: ChatBubbleBottomCenterTextIcon,
  data: CircleStackIcon,
  other: WrenchScrewdriverIcon,
};

const DOT: Record<ActivityStatus, string> = {
  running: "bg-border-focus ring-2 ring-chat-border",
  pending: "bg-warning",
  done: "bg-description-muted",
  failed: "bg-error",
  canceled: "bg-description-muted opacity-50",
};

const CODE =
  "bg-chat-fill min-w-0 truncate rounded px-1 font-[family-name:var(--vscode-editor-font-family)] text-[0.92em]";

function StatusBadge({
  status,
  elapsed,
}: {
  status: ActivityStatus;
  elapsed?: string;
}) {
  switch (status) {
    case "running":
      return (
        <span className="text-description flex shrink-0 items-center gap-1 tabular-nums">
          <Spinner />
          <span className="xs:inline hidden">Running</span>
          {elapsed && <span>{elapsed}</span>}
        </span>
      );
    case "pending":
      return <span className="text-warning shrink-0">Awaiting approval</span>;
    case "done":
      return (
        <span className="text-description flex shrink-0 items-center gap-1 tabular-nums">
          <CheckIcon className="text-success h-3 w-3" aria-label="Completed" />
          {elapsed && <span>{elapsed}</span>}
        </span>
      );
    case "failed":
      return (
        <span className="text-error flex shrink-0 items-center gap-1">
          <XMarkIcon className="h-3 w-3" aria-hidden />
          Failed
        </span>
      );
    case "canceled":
      return <span className="text-description shrink-0">Canceled</span>;
  }
}

function ArgList({ args }: { args: Record<string, unknown> }) {
  const entries = Object.entries(args).filter(
    ([, v]) => v !== undefined && v !== "",
  );
  if (!entries.length) return null;
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      {entries.map(([k, v]) => {
        // a list of words is a list, not JSON
        const text =
          typeof v === "string"
            ? v
            : Array.isArray(v) && v.every((x) => typeof x !== "object")
              ? v.join("\n")
              : JSON.stringify(v);
        const shown = text.length > 240 ? `${text.slice(0, 239)}…` : text;
        return (
          <div key={k} className="flex min-w-0 gap-2">
            <span className="text-description shrink-0">{k}</span>
            <code className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
              {shown}
            </code>
          </div>
        );
      })}
    </div>
  );
}

interface ActivityItemProps {
  toolCallState: ToolCallState;
  tool: Tool | undefined;
  historyIndex: number;
  /** Tool-specific content (diff, plan checklist, question form). Shown in the details. */
  children?: ReactNode;
  defaultOpen?: boolean;
  /** Shown below the row whether the details are open or not. */
  always?: ReactNode;
}

/**
 * One step of the activity timeline: what the tool is doing, whether it is running, finished or
 * failed, and a one-line result taken from what the tool really returned. The arguments and
 * the full output stay behind the expander, so the conversation is not flooded.
 */
export function ActivityItem({
  toolCallState,
  historyIndex,
  children,
  defaultOpen = false,
  always,
}: ActivityItemProps) {
  const activity = useMemo(
    () => describeActivity(toolCallState),
    [toolCallState],
  );
  const shownItems = useMemo(
    () => toolCallStateToContextItems(toolCallState).filter((i) => !i.hidden),
    [toolCallState],
  );
  const [open, setOpen] = useState(defaultOpen);

  const running = activity.status === "running";
  const finished =
    activity.status === "done" ||
    activity.status === "failed" ||
    activity.status === "canceled";
  const elapsed = formatElapsed(
    useToolElapsed(toolCallState.toolCallId, running, finished),
  );

  const args = (toolCallState.parsedArgs ?? {}) as Record<string, unknown>;
  // a command is described by what was made of the arguments
  const plan = planOf(toolCallState);
  const hasArgs = !children && !plan && Object.keys(args).length > 0;
  const expandable =
    !!children ||
    hasArgs ||
    !!plan ||
    shownItems.length > 0 ||
    !!activity.error;
  const Icon = KIND_ICON[activity.kind];
  const failed = activity.status === "failed";

  return (
    <div
      className="relative min-w-0 max-w-full py-1 pl-4 pr-1 text-xs"
      data-testid="activity-item"
      data-status={activity.status}
    >
      <span
        aria-hidden
        className={`absolute -left-[3.5px] top-[10px] h-[7px] w-[7px] rounded-full transition-colors duration-300 ${DOT[activity.status]}`}
      />
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          className={`flex min-w-0 flex-1 items-center gap-1.5 border-none bg-transparent p-0 text-left ${
            running ? "text-foreground" : "text-description"
          } ${expandable ? "hover:text-foreground cursor-pointer" : "cursor-default"}`}
          aria-expanded={expandable ? open : undefined}
          onClick={expandable ? () => setOpen((o) => !o) : undefined}
        >
          <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="shrink-0 font-medium" data-testid="tool-call-title">
            {activity.label}
          </span>
          {activity.target && (
            <code className={CODE} title={activity.target}>
              {activity.target}
            </code>
          )}
          {expandable && (
            <ChevronRightIcon
              className={`h-3 w-3 shrink-0 opacity-60 transition-transform duration-200 ${open ? "rotate-90" : ""}`}
              aria-hidden
            />
          )}
        </button>
        {/* a check mark for "the tool ran" next to "tests failed" would say two things */}
        {!(always && finished) && (
          <StatusBadge status={activity.status} elapsed={elapsed} />
        )}
        {!!toolCallState.output?.length && (
          <ToolTruncateHistoryIcon historyIndex={historyIndex} />
        )}
      </div>

      {(activity.summary || activity.error) && (
        <div
          className={`mt-0.5 min-w-0 pl-5 [overflow-wrap:anywhere] ${failed ? "text-error line-clamp-2" : "text-description"}`}
        >
          {failed ? activity.error : activity.summary}
          {!failed && activity.sources.length > 0 && (
            <>
              {" · "}
              {activity.sources.map((s, i) => (
                <span key={s}>
                  {i > 0 && ", "}
                  <code className="font-[family-name:var(--vscode-editor-font-family)] text-[0.92em]">
                    {s}
                  </code>
                </span>
              ))}
            </>
          )}
        </div>
      )}

      {always}

      {open && expandable && (
        <div className="mt-1.5 flex min-w-0 flex-col gap-2 pl-5">
          {children}
          {plan && <PlanDetails plan={plan} />}
          {hasArgs && <ArgList args={args} />}
          {failed && toolCallState.output?.[0]?.content && (
            <pre className="bg-chat-fill m-0 max-h-40 max-w-full overflow-auto whitespace-pre-wrap rounded p-2 [overflow-wrap:anywhere]">
              {activity.error}
            </pre>
          )}
          {shownItems.length > 0 && !failed && (
            <div className="max-h-[40vh] min-w-0 overflow-y-auto">
              {shownItems.map((item, i) => (
                <ContextItemsPeekItem key={i} contextItem={item} />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** A timeline node for tool UIs that draw their own header (terminal, diff editors). */
export function ActivityNode({
  status,
  children,
}: {
  status: ActivityStatus;
  children: ReactNode;
}) {
  return (
    <div className="relative min-w-0 max-w-full py-1 pl-4 pr-1">
      <span
        aria-hidden
        className={`absolute -left-[3.5px] top-[10px] h-[7px] w-[7px] rounded-full ${DOT[status]}`}
      />
      {children}
    </div>
  );
}
