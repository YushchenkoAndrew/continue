import { ChatHistoryItem } from "core";
import { BuiltInToolNames } from "core/tools/builtIn";
import {
  CUSTOM_TOOL_GROUP,
  CustomToolInfo,
  CustomToolList,
} from "core/tools/custom/types";
import { useCallback, useContext, useEffect, useState } from "react";
import { IdeMessengerContext, IIdeMessenger } from "../context/IdeMessenger";
import { useAppSelector } from "../redux/hooks";

/** Built-in tools that start a process which can take long. */
const STOPPABLE = new Set<string>([
  BuiltInToolNames.RunTests,
  BuiltInToolNames.RunChecks,
]);

/** The user stopped: scripts and test runs that are still going on end now, not at their time limit. */
export function endCustomTools(
  m: IIdeMessenger,
  history: ChatHistoryItem[],
  only?: string,
) {
  for (const call of history.flatMap((h) => h.toolCallStates ?? []))
    if (
      call.status === "calling" &&
      (call.tool?.group === CUSTOM_TOOL_GROUP ||
        STOPPABLE.has(call.toolCall.function.name)) &&
      (!only || call.toolCallId === only)
    )
      m.post("tools/cancel", { toolCallId: call.toolCallId });
}

/** The user's tools, asked for again whenever the config was loaded, which every change leads to. */
export function useCustomTools() {
  const m = useContext(IdeMessengerContext);
  const config = useAppSelector((s) => s.config.config);
  const [list, setList] = useState<CustomToolList>();
  const [error, setError] = useState<string>();

  const load = useCallback(async () => {
    const res = await m.request("customTools/list", undefined);
    if (res.status === "success" && res.content?.tools) setList(res.content);
  }, [m]);
  useEffect(() => {
    void load().catch(() => {}); // a core without custom tools
  }, [load, config]);

  /** Runs a request and shows its error, or the state after it. */
  const act = useCallback(
    async (request: Promise<{ status: string; error?: string }>) => {
      setError(undefined);
      const res = await request;
      if (res.status !== "success") setError(res.error ?? "It did not work.");
      await load();
      return res.status === "success";
    },
    [load],
  );
  const decide = (t: CustomToolInfo, approve: boolean) =>
    act(
      m.request("customTools/decide", {
        path: t.path,
        approve,
        permissions: t.permissions,
      }),
    );
  return { m, list, load, error, act, decide };
}
