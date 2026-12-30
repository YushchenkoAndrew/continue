import { describePermission } from "core/tools/custom/permissions";
import { CustomToolInfo } from "core/tools/custom/types";
import { useState } from "react";
import { useCustomTools } from "../util/customTools";

const button =
  "text-description hover:text-foreground cursor-pointer rounded border-none bg-transparent px-1.5 py-0.5 text-xs";
const primaryButton =
  "bg-primary text-primary-foreground cursor-pointer rounded border-none px-2 py-0.5 text-xs hover:brightness-110";

/** What a script wants to be allowed to do; the parts not approved yet stand out. */
export function PermissionList({ tool }: { tool: CustomToolInfo }) {
  if (tool.permissions.length === 0)
    return (
      <div className="text-description">
        Asks for nothing: it only sees its arguments.
      </div>
    );
  return (
    <ul className="m-0 list-none p-0">
      {tool.permissions.map((p) => (
        <li
          key={p}
          className={
            tool.newPermissions.includes(p)
              ? "text-foreground"
              : "text-description"
          }
        >
          • {describePermission(p)}
          {tool.newPermissions.includes(p) &&
            tool.newPermissions.length < tool.permissions.length &&
            " (new)"}
        </li>
      ))}
    </ul>
  );
}

/**
 * Asks once about every tool that was found and not decided on. The model does not hear of a tool
 * before that. "Later" only hides the question until the next start.
 */
export function CustomToolApproval() {
  const { m, list, error, decide } = useCustomTools();
  const [later, setLater] = useState<string[]>([]);
  const waiting = (list?.tools ?? []).filter(
    (t) => t.status === "needs-approval" && !later.includes(t.path + t.hash),
  );
  const tool = waiting[0];
  if (!tool) return null;
  const again = tool.newPermissions.length < tool.permissions.length;
  const changed = tool.changedSinceApproval && tool.newPermissions.length === 0;
  return (
    <div
      className="border-chat-border bg-chat-fill rounded-chat mx-2 mb-1.5 min-w-0 border border-solid px-3 py-2 text-xs"
      data-testid="custom-tool-approval"
    >
      <div className="text-foreground font-medium">
        {changed
          ? "The code of a custom tool changed: "
          : again
            ? "Custom tool asks for more: "
            : "New custom tool: "}
        {tool.name}
        {waiting.length > 1 && (
          <span className="text-description font-normal">
            {" "}
            (1 of {waiting.length})
          </span>
        )}
      </div>
      <div className="text-description mt-0.5">{tool.description}</div>
      <div className="text-description mt-0.5 truncate" title={tool.path}>
        {tool.source === "workspace" ? "From this workspace: " : ""}
        {tool.path}
      </div>
      <div className="mt-1">
        <PermissionList tool={tool} />
      </div>
      {error && <div className="text-error mt-1">{error}</div>}
      <div className="mt-2 flex flex-wrap items-center gap-1">
        <button
          className={button}
          onClick={() => m.post("openFile", { path: tool.uri })}
        >
          Read the script
        </button>
        <button
          className={button}
          onClick={() => setLater((l) => [...l, tool.path + tool.hash])}
        >
          Later
        </button>
        <div className="flex-1" />
        <button className={button} onClick={() => void decide(tool, false)}>
          Reject
        </button>
        <button
          className={primaryButton}
          onClick={() => void decide(tool, true)}
        >
          Approve
        </button>
      </div>
    </div>
  );
}
