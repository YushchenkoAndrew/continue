import { ChevronRightIcon } from "@heroicons/react/24/outline";
import { ToolCallState } from "core";
import { describeGroup } from "../../../util/toolSummary";
import { getGroupActionVerb } from "./utils";

interface GroupedToolCallHeaderProps {
  toolCallStates: ToolCallState[];
  activeCalls: ToolCallState[];
  open: boolean;
  onToggle: () => void;
}

export function GroupedToolCallHeader({
  toolCallStates,
  activeCalls,
  open,
  onToggle,
}: GroupedToolCallHeaderProps) {
  const breakdown = describeGroup(toolCallStates);
  return (
    <button
      type="button"
      className="text-description hover:text-foreground flex w-full min-w-0 cursor-pointer items-center gap-1.5 border-none bg-transparent px-0 py-1 text-left text-xs transition-colors duration-200"
      data-testid="performing-actions"
      aria-expanded={open}
      onClick={onToggle}
    >
      <ChevronRightIcon
        className={`h-3 w-3 shrink-0 transition-transform duration-200 ${open ? "rotate-90" : ""}`}
        aria-hidden
      />
      <span className="min-w-0 truncate">
        <span className="font-medium">
          {getGroupActionVerb(toolCallStates)} {activeCalls.length}{" "}
          {activeCalls.length === 1 ? "action" : "actions"}
        </span>
        {breakdown && <span className="opacity-70"> · {breakdown}</span>}
      </span>
    </button>
  );
}
