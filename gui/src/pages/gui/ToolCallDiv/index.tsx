import { ToolCallState } from "core";
import { BuiltInToolNames } from "core/tools/builtIn";
import { memo, useState } from "react";
import { DataPanel } from "../../../components/data/DataPanel";
import { useAppSelector } from "../../../redux/hooks";
import { RootState } from "../../../redux/store";
import { describeActivity } from "../../../util/toolSummary";
import { ApprovalCard } from "./ApprovalCard";
import { ActivityItem, ActivityNode } from "./ActivityItem";
import FunctionSpecificToolCallDiv from "./FunctionSpecificToolCallDiv";
import { GroupedToolCallHeader } from "./GroupedToolCallHeader";
import { McpAppRenderer } from "./MCPAppRenderer";
import { TestResultPanel } from "./TestResultPanel";
import { ToolCallDisplay } from "./ToolCallDisplay";
import { useWaitingFor } from "./useWaitingFor";
import { getStatusIcon } from "./utils";

// Tools whose own UI is the point (a diff, a checklist, a question form): it is the body of
// the activity row and starts expanded.
const SPECIFIC_CONTENT = new Set<string>([
  BuiltInToolNames.CreateNewFile,
  BuiltInToolNames.EditExistingFile,
  BuiltInToolNames.ReplaceLines,
  BuiltInToolNames.InsertLines,
  BuiltInToolNames.ApplyPatch,
  BuiltInToolNames.UpdatePlan,
  BuiltInToolNames.AskUser,
]);

// Tools that draw their own header and status (terminal output, inline diff editors).
const SELF_HEADED = new Set<string>([
  BuiltInToolNames.SingleFindAndReplace,
  BuiltInToolNames.MultiEdit,
  BuiltInToolNames.RunTerminalCommand,
]);

/** Vertical line that ties consecutive activities into one timeline. */
function Timeline({ children }: { children: React.ReactNode }) {
  return (
    <div className="border-chat-border relative ml-[17px] mr-2 min-w-0 max-w-full border-0 border-l border-solid">
      {children}
    </div>
  );
}

interface ToolCallDivProps {
  toolCallStates: ToolCallState[];
  historyIndex: number;
}

export const ToolCallDiv = memo(function ToolCallDiv({
  toolCallStates,
  historyIndex,
}: ToolCallDivProps) {
  const [open, setOpen] = useState(true);
  const availableTools = useAppSelector(
    (state: RootState) => state.config.config.tools,
  );

  const waitingFor = useWaitingFor();

  if (!toolCallStates?.length) return null;

  const isStreamingComplete = toolCallStates.every(
    (toolCall) => toolCall.status !== "generating",
  );

  const shouldShowGroupedUI = toolCallStates.length > 1 && isStreamingComplete;
  const activeCalls = toolCallStates.filter(
    (call) => call.status !== "canceled",
  );
  const pendingCalls = toolCallStates.filter((call) => call.status !== "done");

  const renderToolCall = (toolCallState: ToolCallState) => {
    const tool = availableTools.find(
      (tool) => toolCallState.toolCall.function?.name === tool.function.name,
    );
    const functionName = toolCallState.toolCall.function?.name ?? "";

    if (toolCallState.mcpUiState) {
      return (
        <ActivityNode status={describeActivity(toolCallState).status}>
          <ToolCallDisplay
            icon={getStatusIcon(toolCallState.status)}
            tool={tool}
            toolCallState={toolCallState}
            historyIndex={historyIndex}
          >
            <McpAppRenderer toolCallState={toolCallState} />
          </ToolCallDisplay>
        </ActivityNode>
      );
    }

    const waiting = waitingFor(toolCallState);
    if (waiting) {
      return (
        <ActivityNode status="pending">
          <ApprovalCard
            call={toolCallState}
            historyIndex={historyIndex}
            waiting={waiting}
          />
        </ActivityNode>
      );
    }

    if (SELF_HEADED.has(functionName)) {
      return (
        <ActivityNode status={describeActivity(toolCallState).status}>
          <FunctionSpecificToolCallDiv
            toolCallState={toolCallState}
            historyIndex={historyIndex}
          />
        </ActivityNode>
      );
    }

    const specific = SPECIFIC_CONTENT.has(functionName);
    const testResult = toolCallState.output?.find(
      (i) => i.testResult,
    )?.testResult;
    const view = toolCallState.output?.find((i) => i.view)?.view;
    // a chart, a report or a table for the user is what was asked for; the rows of a query and links
    // are there when one opens the call
    // what was stopped halfway is no result
    const isResult =
      toolCallState.status !== "canceled" &&
      (view?.kind === "chart" ||
        view?.kind === "report" ||
        (view?.kind === "table" && !!view.display));
    return (
      <ActivityItem
        tool={tool}
        toolCallState={toolCallState}
        historyIndex={historyIndex}
        defaultOpen={specific}
        always={
          testResult ? (
            <TestResultPanel
              result={testResult}
              stopped={toolCallState.status === "canceled"}
            />
          ) : isResult ? (
            <div className="mt-1.5 min-w-0 pl-5">
              <DataPanel view={view!} />
            </div>
          ) : undefined
        }
      >
        {specific ? (
          <FunctionSpecificToolCallDiv
            toolCallState={toolCallState}
            historyIndex={historyIndex}
          />
        ) : view && !isResult ? (
          <DataPanel view={view} />
        ) : undefined}
      </ActivityItem>
    );
  };

  if (shouldShowGroupedUI) {
    return (
      <div className="mx-4 my-0.5 min-w-0 max-w-full">
        <GroupedToolCallHeader
          toolCallStates={toolCallStates}
          activeCalls={pendingCalls.length > 0 ? pendingCalls : activeCalls}
          open={open}
          onToggle={() => setOpen(!open)}
        />
        {open && (
          <Timeline>
            {toolCallStates.map((toolCallState) => (
              <div key={toolCallState.toolCallId}>
                {renderToolCall(toolCallState)}
              </div>
            ))}
          </Timeline>
        )}
      </div>
    );
  }

  return (
    <div className="my-0.5">
      <Timeline>
        {toolCallStates.map((toolCallState) => (
          <div key={toolCallState.toolCallId}>
            {renderToolCall(toolCallState)}
          </div>
        ))}
      </Timeline>
    </div>
  );
});
