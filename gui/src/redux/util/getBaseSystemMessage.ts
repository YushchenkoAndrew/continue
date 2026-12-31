import { ModelDescription, Tool } from "core";
import {
  DATA_TOOLS_INSTRUCTION,
  DEFAULT_AGENT_SYSTEM_MESSAGE,
  DEFAULT_CHAT_SYSTEM_MESSAGE,
  DEFAULT_PLAN_SYSTEM_MESSAGE,
  GIT_TOOLS_INSTRUCTION,
} from "core/llm/defaultSystemMessages";
import {
  BuiltInToolNames,
  DATA_TOOL_NAMES,
  DATABASE_TOOL_NAMES,
  GIT_TOOL_NAMES,
} from "core/tools/builtIn";

const SUBJECT_TOOLS = new Set<string>([
  ...DATABASE_TOOL_NAMES,
  ...DATA_TOOL_NAMES,
  BuiltInToolNames.Research,
]);

export const NO_TOOL_WARNING =
  "\n\nTHE USER HAS NOT PROVIDED ANY TOOLS, DO NOT ATTEMPT TO USE ANY TOOLS. STOP AND LET THE USER KNOW THAT THERE ARE NO TOOLS AVAILABLE. The user can provide tools by enabling them in the Tool Policies section of the notch (wrench icon)";

export function getBaseSystemMessage(
  messageMode: string,
  model: ModelDescription,
  activeTools?: Tool[],
): string {
  let baseMessage: string;

  if (messageMode === "agent") {
    baseMessage = model.baseAgentSystemMessage ?? DEFAULT_AGENT_SYSTEM_MESSAGE;
  } else if (messageMode === "plan") {
    baseMessage = model.basePlanSystemMessage ?? DEFAULT_PLAN_SYSTEM_MESSAGE;
  } else {
    baseMessage = model.baseChatSystemMessage ?? DEFAULT_CHAT_SYSTEM_MESSAGE;
  }

  // Add no-tools warning for agent/plan modes when no tools are available
  if (messageMode !== "chat" && (!activeTools || activeTools.length === 0)) {
    baseMessage += NO_TOOL_WARNING;
  }

  // also with a custom base message: the instruction belongs to the tools, not to the prompt
  if (activeTools?.some((t) => GIT_TOOL_NAMES.has(t.function.name))) {
    baseMessage += `\n\n${GIT_TOOLS_INSTRUCTION}`;
  }

  if (activeTools?.some((t) => SUBJECT_TOOLS.has(t.function.name))) {
    baseMessage += `\n\n${DATA_TOOLS_INSTRUCTION}`;
  }

  return baseMessage;
}
