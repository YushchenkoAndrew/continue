import { ChatHistoryItem } from "core";
import {
  CUSTOM_TOOL_GROUP,
  CustomToolInfo,
  CustomToolList,
} from "core/tools/custom/types";
import { useCallback, useContext, useEffect, useState } from "react";
import { IdeMessengerContext, IIdeMessenger } from "../context/IdeMessenger";
import { useAppSelector } from "../redux/hooks";

/**
 * The user stopped: scripts, test runs, queries and requests that are still going on end now, not at
 * their time limit. Core is told of every call that runs; it knows itself what can be ended.
 */
export function endCustomTools(
  m: IIdeMessenger,
  history: ChatHistoryItem[],
  only?: string,
) {
  for (const call of history.flatMap((h) => h.toolCallStates ?? []))
    if (
      (!only || call.toolCallId === only) &&
      (call.status === "calling" ||
        // waits for the user: what was shown for it can no longer be approved
        (call.status === "generated" && !!call.processedArgs?.plan))
    )
      m.post("tools/cancel", {
        toolCallId: call.toolCallId,
        // a no to this one, not a stop of everything
        ...(only && call.status === "generated" && { rejected: true }),
      });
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
        hash: t.hash,
      }),
    );
  return { m, list, load, error, act, decide };
}
