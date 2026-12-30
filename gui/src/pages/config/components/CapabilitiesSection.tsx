import type { ChangeRequest } from "core/capabilities/manager";
import type {
  CapabilityFacts,
  CapabilityInfo,
  CapabilityList,
  CapabilityStatus,
  Check,
  DraftInfo,
  Kind,
} from "core/capabilities/types";
import { useCallback, useContext, useEffect, useState } from "react";
import {
  CapabilityDetails,
  Checks,
} from "../../../components/CapabilityDetails";
import ToggleSwitch from "../../../components/gui/Switch";
import { Button, Card, EmptyState } from "../../../components/ui";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import { useAppSelector } from "../../../redux/hooks";
import { getRelativeTime } from "../../../util/relativeTime";
import { ConfigHeader } from "./ConfigHeader";
import { CustomToolsSection } from "./CustomToolsSection";

const STATUS: Record<CapabilityStatus, { text: string; color: string }> = {
  ready: { text: "Ready", color: "bg-success" },
  "needs-approval": { text: "Needs approval", color: "bg-warning" },
  rejected: { text: "Rejected", color: "bg-description-muted" },
  disabled: { text: "Off", color: "bg-description-muted" },
  conflict: { text: "Name conflict", color: "bg-error" },
  invalid: { text: "Cannot be loaded", color: "bg-error" },
};
const DRAFT: Record<DraftInfo["state"], { text: string; color: string }> = {
  awaiting_approval: { text: "Waits for you", color: "bg-warning" },
  validation_failed: { text: "Not ready", color: "bg-error" },
  rejected: { text: "Rejected", color: "bg-description-muted" },
};
const link =
  "text-description hover:text-foreground cursor-pointer border-none bg-transparent p-0 text-xs underline";

/** A change the user is looking at: the content it is about goes back with the answer. */
interface Asked {
  change: ChangeRequest;
  facts: CapabilityFacts & { hash: string };
}

const WORDS: Record<ChangeRequest["action"], string> = {
  install: "Approve & Install",
  revert: "Go back to this version",
  remove: "Remove",
  enable: "Switch on",
  disable: "Switch off",
};

/** Drafts, skills, workflows, and the custom tools with what they have in common with these. */
export function CapabilitiesSection() {
  const m = useContext(IdeMessengerContext);
  const config = useAppSelector((s) => s.config.config);
  const [list, setList] = useState<CapabilityList>();
  const [error, setError] = useState<string>();
  const [asked, setAsked] = useState<Asked>();
  const [query, setQuery] = useState("");
  const [checked, setChecked] = useState<Record<string, Check[]>>({});

  const load = useCallback(async () => {
    const r = await m.request("capabilities/list", undefined);
    if (r.status === "success" && r.content?.capabilities) setList(r.content);
  }, [m]);
  useEffect(() => {
    void load().catch(() => {}); // a core without capabilities
  }, [load, config]);

  const ask = async (change: ChangeRequest, atOnce = false) => {
    setError(undefined);
    const r = await m.request("capabilities/plan", change);
    if (r.status !== "success") return setError(r.error);
    if (atOnce) return apply({ change, facts: r.content });
    setAsked({ change, facts: r.content });
  };
  const apply = async ({ change, facts }: Asked) => {
    const r = await m.request("capabilities/apply", {
      ...change,
      hash: facts.hash,
    });
    setAsked(undefined);
    if (r.status !== "success") setError(r.error);
    await load();
  };
  const validate = async (kind: Kind, name: string) => {
    const r = await m.request("capabilities/validate", { kind, name });
    if (r.status !== "success") return setError(r.error);
    setChecked((c) => ({ ...c, [`${kind}:${name}`]: r.content }));
    await load();
  };

  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const fits = (c: { name: string; description?: string }) =>
    words.every((w) =>
      `${c.name} ${c.description ?? ""}`.toLowerCase().includes(w),
    );
  const of = (kind: Kind) =>
    (list?.capabilities ?? []).filter((c) => c.kind === kind && fits(c));
  const drafts = (list?.drafts ?? []).filter(fits);

  const confirm = (key: string) =>
    asked &&
    `${asked.change.kind}:${asked.change.name}` === key && (
      <div
        className="border-command-border mt-1 flex flex-col gap-2 rounded border border-solid p-2"
        data-testid="capability-confirm"
      >
        <CapabilityDetails facts={asked.facts} />
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="sm" onClick={() => setAsked(undefined)}>
            Cancel
          </Button>
          <span className="flex-1" />
          <Button size="sm" onClick={() => void apply(asked)}>
            {WORDS[asked.change.action]}
          </Button>
        </div>
      </div>
    );

  const row = (c: CapabilityInfo) => (
    <CapabilityRow
      key={c.path}
      c={c}
      checks={checked[`${c.kind}:${c.name}`]}
      onOpen={(uri) => m.post("openFile", { path: uri })}
      onChange={(action, version) =>
        void ask(
          { action, kind: c.kind, name: c.name, version },
          action === "enable" || action === "disable",
        )
      }
      onValidate={() => void validate(c.kind, c.name)}
    >
      {confirm(`${c.kind}:${c.name}`)}
    </CapabilityRow>
  );

  return (
    <div className="space-y-2" data-testid="capabilities">
      <ConfigHeader className="pr-2" title="Capabilities" variant="sm" />
      <div className="text-description px-2 text-xs">
        Skills are instructions, tools are scripts, workflows are lists of
        steps. The agent can draft them; only you can install them. Ask for one
        in the chat, for example: “Turn what we just did into a reusable skill.”
      </div>
      <input
        aria-label="Search skills, tools and workflows"
        className="bg-input text-input-foreground border-input-border mx-2 box-border w-[calc(100%-1rem)] rounded border border-solid px-2 py-1 text-xs"
        placeholder="Search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {error && (
        <div
          role="alert"
          className="text-error whitespace-pre-wrap px-2 text-xs"
        >
          {error}
        </div>
      )}
      {drafts.length > 0 && (
        <Group title="Drafts of the agent (not active)">
          {drafts.map((d) => {
            const key = `${d.kind}:${d.name}`;
            return (
              <div key={key} className="min-w-0 py-1 text-xs">
                <Head
                  color={DRAFT[d.state].color}
                  name={d.name}
                  about={`${DRAFT[d.state].text} · ${d.kind}${d.version ? ` · ${d.replaces ? `${d.replaces} → ` : ""}${d.version}` : ""}`}
                />
                <div className="mt-1 pl-4">
                  <Checks checks={d.checks} />
                </div>
                <div className="mt-1 flex flex-wrap gap-3 pl-4">
                  {d.state === "awaiting_approval" && (
                    <button
                      className={link}
                      onClick={() =>
                        void ask({
                          action: "install",
                          kind: d.kind,
                          name: d.name,
                        })
                      }
                    >
                      Review & install
                    </button>
                  )}
                  <button
                    className={link}
                    onClick={() => void validate(d.kind, d.name)}
                  >
                    Check again
                  </button>
                  <button
                    className={link}
                    onClick={() =>
                      void m
                        .request("capabilities/dropDraft", {
                          kind: d.kind,
                          name: d.name,
                        })
                        .then(load)
                    }
                  >
                    Discard
                  </button>
                </div>
                {asked?.change.action === "install" && confirm(key)}
              </div>
            );
          })}
        </Group>
      )}
      <Group title="Skills">
        {of("skill").map(row)}
        {of("skill").length === 0 && (
          <EmptyState message={query ? "No skill fits." : "No skills yet."} />
        )}
      </Group>
      <Group title="Workflows">
        {of("workflow").map(row)}
        {of("workflow").length === 0 && (
          <EmptyState
            message={query ? "No workflow fits." : "No workflows yet."}
          />
        )}
      </Group>
      <CustomToolsSection
        fits={fits}
        extras={(path) => {
          const c = list?.capabilities.find((x) => x.path === path);
          if (!c) return null;
          const key = `tool:${c.name}`;
          return (
            <>
              <div className="mt-1 flex flex-wrap gap-3 pl-4">
                <button
                  className={link}
                  onClick={() => void validate("tool", c.name)}
                >
                  Run its tests
                </button>
                <button
                  className={link}
                  onClick={() =>
                    void ask({ action: "remove", kind: "tool", name: c.name })
                  }
                >
                  Remove
                </button>
              </div>
              <Earlier
                c={c}
                onRevert={(version) =>
                  void ask({
                    action: "revert",
                    kind: "tool",
                    name: c.name,
                    version,
                  })
                }
              />
              {checked[key] && (
                <div className="mt-1 pl-4">
                  <Checks checks={checked[key]} />
                </div>
              )}
              {asked?.change.action !== "install" && confirm(key)}
            </>
          );
        }}
      />
    </div>
  );
}

const Group = ({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) => (
  <Card>
    <div className="text-description pb-1 text-xs">{title}</div>
    <div className="divide-chat-border space-y-1">{children}</div>
  </Card>
);

const Head = ({
  color,
  name,
  about,
}: {
  color: string;
  name: string;
  about: string;
}) => (
  <span className="flex min-w-0 items-baseline gap-2">
    <span className={`h-2 w-2 flex-shrink-0 rounded-full ${color}`} />
    {/* where both do not fit, the rest goes below the name and not over it */}
    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
      <span className="font-medium [overflow-wrap:anywhere]">{name}</span>
      <span className="text-description">{about}</span>
    </span>
  </span>
);

function Earlier({
  c,
  onRevert,
}: {
  c: CapabilityInfo;
  onRevert: (version: string) => void;
}) {
  const versions = [
    ...new Set(
      c.history.filter((h) => h.hash !== c.hash).map((h) => h.version),
    ),
  ];
  if (versions.length === 0) return null;
  return (
    <div className="text-description mt-1 pl-4">
      Earlier versions:{" "}
      {versions.map((v) => (
        <button key={v} className={`${link} mr-2`} onClick={() => onRevert(v)}>
          {v}
        </button>
      ))}
    </div>
  );
}

function CapabilityRow({
  c,
  checks,
  onOpen,
  onChange,
  onValidate,
  children,
}: {
  c: CapabilityInfo;
  checks?: Check[];
  onOpen: (uri: string) => void;
  onChange: (action: ChangeRequest["action"], version?: string) => void;
  onValidate: () => void;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const dir = c.uri.slice(0, c.uri.lastIndexOf("/") + 1);
  return (
    <div className="min-w-0 py-1 text-xs" data-testid={`capability-${c.kind}`}>
      <div className="flex min-w-0 items-center gap-2">
        <button
          className="text-foreground min-w-0 flex-1 cursor-pointer border-none bg-transparent p-0 text-left text-xs"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <Head
            color={STATUS[c.status].color}
            name={c.name}
            about={`${STATUS[c.status].text}${c.version ? ` · ${c.version}` : ""} · ${c.scope === "workspace" ? "workspace" : "all workspaces"}`}
          />
        </button>
        {(c.status === "ready" || c.status === "disabled") && (
          <ToggleSwitch
            isToggled={c.status === "ready"}
            onToggle={() =>
              onChange(c.status === "ready" ? "disable" : "enable")
            }
            text=""
          />
        )}
      </div>
      <div className="text-description mt-0.5 pl-4 [overflow-wrap:anywhere]">
        {c.description}
      </div>
      {c.problem && (
        <div className="text-warning mt-0.5 pl-4 [overflow-wrap:anywhere]">
          {c.problem}
        </div>
      )}
      {open && (
        <div className="text-description mt-1 min-w-0 space-y-1 pl-4">
          <div className="break-all">{c.path}</div>
          {c.files.length > 1 && (
            <div>
              Files:{" "}
              {c.files.map((f) => (
                <button
                  key={f}
                  className={`${link} mr-2`}
                  onClick={() => onOpen(dir + encodeURI(f))}
                >
                  {f}
                </button>
              ))}
            </div>
          )}
          {c.needs.length > 0 && <div>Uses: {c.needs.join("; ")}</div>}
          {c.lastUsedAt && <div>Last used {getRelativeTime(c.lastUsedAt)}</div>}
        </div>
      )}
      <Earlier c={c} onRevert={(v) => onChange("revert", v)} />
      {checks && (
        <div className="mt-1 pl-4">
          <Checks checks={checks} />
        </div>
      )}
      <div className="mt-1 flex flex-wrap gap-3 pl-4">
        <button className={link} onClick={() => onOpen(c.uri)}>
          Open
        </button>
        {c.status === "needs-approval" && (
          <button className={link} onClick={() => onChange("install")}>
            Review & approve
          </button>
        )}
        <button className={link} onClick={onValidate}>
          Check
        </button>
        <button className={link} onClick={() => onChange("remove")}>
          Remove
        </button>
      </div>
      {children}
    </div>
  );
}
