import {
  CUSTOM_TOOL_GROUP,
  CustomToolInfo,
  CustomToolSource,
  CustomToolStatus,
} from "core/tools/custom/types";
import { useState } from "react";
import { PermissionList } from "../../../components/CustomToolApproval";
import ToggleSwitch from "../../../components/gui/Switch";
import { Button, Card, EmptyState } from "../../../components/ui";
import { getRelativeTime } from "../../../util/relativeTime";
import { useCustomTools } from "../../../util/customTools";
import { ConfigHeader } from "./ConfigHeader";
import { ToolPoliciesGroup } from "./ToolPoliciesGroup";

const STATUS: Record<CustomToolStatus, { text: string; color: string }> = {
  ready: { text: "Ready", color: "bg-success" },
  "needs-approval": { text: "Needs approval", color: "bg-warning" },
  rejected: { text: "Rejected", color: "bg-description-muted" },
  disabled: { text: "Off", color: "bg-description-muted" },
  conflict: { text: "Name conflict", color: "bg-error" },
  invalid: { text: "Cannot be loaded", color: "bg-error" },
};

const link =
  "text-description hover:text-foreground cursor-pointer border-none bg-transparent p-0 text-xs underline";

/** The user's own tools: what was found, in which state, and what can be done about it. */
export function CustomToolsSection({
  extras,
  fits,
}: {
  /** What it has in common with skills and workflows: versions, tests, removal. */
  extras?: (path: string) => React.ReactNode;
  fits?: (tool: { name: string; description?: string }) => boolean;
} = {}) {
  const { m, list, load, error, act, decide } = useCustomTools();
  const [creating, setCreating] = useState(false);
  const all = list?.tools ?? [];
  const tools = fits ? all.filter(fits) : all;

  return (
    <div className="space-y-2">
      <ConfigHeader
        className="pr-2"
        title="Custom Tools"
        variant="sm"
        onAddClick={() => setCreating((c) => !c)}
        addButtonTooltip="Create a tool"
        showAddButton
      />
      {creating && (
        <CreateTool
          onCancel={() => setCreating(false)}
          onCreate={async (name, source) => {
            const ok = await act(
              m.request("customTools/create", { name, source }),
            );
            if (ok) setCreating(false);
          }}
        />
      )}
      {error && <div className="text-error px-2 text-xs">{error}</div>}
      <Card>
        {tools.length === 0 ? (
          <EmptyState
            message={
              all.length > 0
                ? "No tool fits."
                : "No custom tools. Click the + button to write one in JavaScript."
            }
          />
        ) : (
          <div className="divide-chat-border space-y-1">
            {tools.map((t) => (
              <ToolRow
                key={t.path}
                tool={t}
                onOpen={() => m.post("openFile", { path: t.uri })}
                onReload={() =>
                  void act(m.request("customTools/reload", { path: t.path }))
                }
                onDecide={(approve) => void decide(t, approve)}
                onToggle={(enabled) =>
                  void act(
                    m.request("customTools/setEnabled", {
                      path: t.path,
                      enabled,
                    }),
                  )
                }
                onExpand={() => void load()}
              >
                {extras?.(t.path)}
              </ToolRow>
            ))}
          </div>
        )}
      </Card>
      {list && (
        <div className="text-description text-2xs px-2">
          Looked for in{" "}
          {list.directories
            .map((d) => `${d.path}${d.exists ? "" : " (not there)"}`)
            .join(", ")}
        </div>
      )}
    </div>
  );
}

function CreateTool(props: {
  onCreate: (name: string, source: CustomToolSource) => Promise<void>;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [source, setSource] = useState<CustomToolSource>("workspace");
  const usable = /^[a-zA-Z][\w-]{0,63}$/.test(name);
  return (
    <Card>
      <form
        className="flex flex-wrap items-center gap-2 text-xs"
        onSubmit={(e) => {
          e.preventDefault();
          if (usable) void props.onCreate(name, source);
        }}
      >
        <input
          autoFocus
          aria-label="Name of the tool"
          className="bg-input text-input-foreground border-input-border min-w-0 flex-1 rounded border border-solid px-2 py-1 text-xs"
          placeholder="count_project_files"
          value={name}
          onChange={(e) => setName(e.target.value.trim())}
        />
        <select
          aria-label="Where to create it"
          className="bg-input text-input-foreground border-input-border rounded border border-solid px-1 py-1 text-xs"
          value={source}
          onChange={(e) => setSource(e.target.value as CustomToolSource)}
        >
          <option value="workspace">This workspace</option>
          <option value="user">All workspaces</option>
        </select>
        <Button type="submit" size="sm" disabled={!usable}>
          Create
        </Button>
        <button type="button" className={link} onClick={props.onCancel}>
          Cancel
        </button>
      </form>
      {name && !usable && (
        <div className="text-error mt-1 text-xs">
          A letter first, then letters, digits, _ or -.
        </div>
      )}
    </Card>
  );
}

function ToolRow({
  tool,
  onOpen,
  onReload,
  onDecide,
  onToggle,
  onExpand,
  children,
}: {
  tool: CustomToolInfo;
  onOpen: () => void;
  onReload: () => void;
  onDecide: (approve: boolean) => void;
  onToggle: (enabled: boolean) => void;
  onExpand: () => void;
  children?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const status = STATUS[tool.status];
  const canToggle = tool.status === "ready" || tool.status === "disabled";
  const run = tool.lastRun;
  return (
    <div className="min-w-0 py-1 text-xs" data-testid="custom-tool">
      <div className="flex min-w-0 items-center gap-2">
        <button
          className="text-foreground flex min-w-0 flex-1 cursor-pointer items-baseline gap-2 border-none bg-transparent p-0 text-left text-xs"
          aria-expanded={open}
          onClick={() => {
            if (!open) onExpand();
            setOpen(!open);
          }}
        >
          <span
            className={`h-2 w-2 flex-shrink-0 rounded-full ${status.color}`}
          />
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
            <span className="font-medium [overflow-wrap:anywhere]">
              {tool.name}
            </span>
            <span className="text-description">
              {status.text}
              {tool.version && ` · ${tool.version}`} · {tool.language} ·{" "}
              {tool.source === "workspace" ? "workspace" : "all workspaces"}
            </span>
          </span>
        </button>
        {canToggle && (
          <ToggleSwitch
            isToggled={tool.status === "ready"}
            onToggle={() => onToggle(tool.status !== "ready")}
            text=""
          />
        )}
      </div>
      {tool.problem && (
        <div className="text-error mt-1 whitespace-pre-wrap break-words pl-4">
          {tool.problem}
        </div>
      )}
      {tool.status === "needs-approval" && (
        <div className="mt-1 pl-4">
          <PermissionList tool={tool} />
        </div>
      )}
      {open && (
        <div className="text-description mt-1 min-w-0 space-y-1 pl-4">
          {tool.description && <div>{tool.description}</div>}
          <div className="break-all">{tool.path}</div>
          {tool.status !== "needs-approval" && tool.status !== "invalid" && (
            <PermissionList tool={tool} />
          )}
          {tool.changedSinceApproval && (
            <div className="text-warning">
              {tool.pinned
                ? "The code changed since you approved it. It does not run until you approve it again."
                : "The code changed since you approved it; its permissions did not."}
            </div>
          )}
          <div>Time limit: {tool.timeoutMs / 1000} s</div>
          {tool.parameters && (
            <pre className="bg-chat-fill m-0 max-h-48 max-w-full overflow-auto rounded p-1.5">
              {JSON.stringify(tool.parameters, null, 2)}
            </pre>
          )}
          {run && (
            <div>
              {tool.runs} run{tool.runs > 1 ? "s" : ""}, {tool.failures} failed.
              Last {getRelativeTime(run.at)}: {run.ok ? "worked" : "failed"}{" "}
              after {run.durationMs} ms
              {run.error && (
                <div className="text-error whitespace-pre-wrap break-words">
                  {run.error}
                </div>
              )}
              {run.logs.length > 0 && (
                <pre className="bg-chat-fill m-0 mt-1 max-h-32 max-w-full overflow-auto rounded p-1.5">
                  {run.logs.join("\n")}
                </pre>
              )}
            </div>
          )}
        </div>
      )}
      <div className="mt-1 flex flex-wrap gap-3 pl-4">
        <button className={link} onClick={onOpen}>
          Open
        </button>
        <button className={link} onClick={onReload}>
          Reload
        </button>
        {(tool.status === "needs-approval" || tool.status === "rejected") && (
          <button className={link} onClick={() => onDecide(true)}>
            Approve
          </button>
        )}
        {(tool.status === "needs-approval" ||
          tool.status === "ready" ||
          tool.status === "disabled") && (
          <button className={link} onClick={() => onDecide(false)}>
            {tool.status === "needs-approval" ? "Reject" : "Withdraw approval"}
          </button>
        )}
      </div>
      {children}
    </div>
  );
}
