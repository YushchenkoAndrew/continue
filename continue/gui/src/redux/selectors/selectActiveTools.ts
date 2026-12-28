import { createSelector } from "@reduxjs/toolkit";
import { Tool } from "core";
import { modelSupportsNativeTools } from "core/llm/toolSupport";
import { BUILT_IN_GROUP_NAME, GIT_TOOL_NAMES } from "core/tools/builtIn";
import { CUSTOM_TOOL_GROUP } from "core/tools/custom/types";
import { selectSelectedChatModel } from "../slices/configSlice";
import { DEFAULT_TOOL_SETTING } from "../slices/uiSlice";
import { RootState } from "../store";

export const selectActiveTools = createSelector(
  [
    (store: RootState) => store.session.mode,
    (store: RootState) => store.config.config.tools,
    (store: RootState) => store.ui.toolSettings,
    (store: RootState) => store.ui.toolGroupSettings,
    selectSelectedChatModel,
  ],
  (mode, tools, policies, groupPolicies, model): Tool[] => {
    const enabledTools = tools.filter((tool) => {
      const toolPolicy =
        policies[tool.function.name] ??
        tool.defaultToolPolicy ??
        DEFAULT_TOOL_SETTING;
      return (
        toolPolicy !== "disabled" && groupPolicies[tool.group] !== "exclude"
      );
    });
    if (mode === "chat") {
      // Chat only reads Git, and only with a model that has real tool calling
      if (!model || !modelSupportsNativeTools(model)) return [];
      return enabledTools.filter(
        (t) =>
          t.group === BUILT_IN_GROUP_NAME &&
          t.readonly &&
          GIT_TOOL_NAMES.has(t.function.name),
      );
    }
    if (mode === "plan") {
      return enabledTools.filter(
        (t) =>
          t.readonly ||
          (t.group !== BUILT_IN_GROUP_NAME && t.group !== CUSTOM_TOOL_GROUP),
      );
    }
    return enabledTools;
  },
);
