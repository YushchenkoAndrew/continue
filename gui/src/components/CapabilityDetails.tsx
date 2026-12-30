import type { CapabilityFacts, Check } from "core/capabilities/types";
import { useState } from "react";
import {
  Code,
  Facts,
  More,
  Note,
  Row,
  TextBlock,
} from "../pages/gui/ToolCallDiv/approvalParts";
import { ChangeExcerpt } from "../pages/gui/ToolCallDiv/ChangeExcerpt";

/** What was looked at, each with its result. */
export function Checks({ checks }: { checks: readonly Check[] }) {
  return (
    <ul className="m-0 list-none p-0">
      {checks.map((c) => (
        <li key={c.name} className="[overflow-wrap:anywhere]">
          <span className={c.ok ? "text-success" : "text-error"} aria-hidden>
            {c.ok ? "✓" : "✗"}
          </span>
          <span className="sr-only">{c.ok ? "Passed: " : "Wrong: "}</span>{" "}
          {c.name}
          {c.detail && <span className="text-description"> · {c.detail}</span>}
        </li>
      ))}
    </ul>
  );
}

const WHAT = {
  skill: "Instructions for the agent. A skill runs nothing.",
  tool: "A script the agent can call.",
  workflow: "Steps, each an ordinary tool call or work for the agent.",
};

/**
 * All there is to know about a capability before it is installed or changed: the same in the chat
 * and in the settings, from the same facts that core compares when it is approved.
 */
export function CapabilityDetails({ facts }: { facts: CapabilityFacts }) {
  const [open, setOpen] = useState(false);
  const added = facts.permissions?.filter((p) => p.isNew).length ?? 0;
  const some = added > 0 && added < (facts.permissions?.length ?? 0);
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="capability">
      <Facts>
        <Row name="Name">
          <Code>{facts.name}</Code>{" "}
          <span className="text-description">
            {facts.from !== undefined
              ? `${facts.from} → ${facts.version || "without a version"}`
              : facts.version}
          </span>
        </Row>
        <Row name="What">
          {facts.description}{" "}
          <span className="text-description">{WHAT[facts.what]}</span>
        </Row>
        {facts.place && (
          <Row name="Place">
            <Code>{facts.place}</Code>
          </Row>
        )}
      </Facts>
      {!!facts.steps?.length && (
        <ol aria-label="Steps" className="m-0 min-w-0 pl-5">
          {facts.steps.map((s) => (
            <li key={s} className="[overflow-wrap:anywhere]">
              {s}
            </li>
          ))}
        </ol>
      )}
      {facts.files.some((f) => f.hunks?.length || f.op === "delete") && (
        <ChangeExcerpt changes={facts.files} />
      )}
      {/* next to the buttons: a long script must not push these out of sight */}
      {(facts.permissions || facts.checks.length > 0) && (
        <Facts>
          {facts.permissions && (
            <Row name="May">
              {facts.permissions.length === 0 ? (
                "Nothing: it only sees its arguments."
              ) : (
                <ul className="m-0 list-none p-0" aria-label="Permissions">
                  {facts.permissions.map((p) => (
                    <li key={p.text}>
                      {p.text}
                      {p.isNew && some && (
                        <span className="text-warning"> (new)</span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </Row>
          )}
          {facts.checks.length > 0 && (
            <Row name="Checked">
              <Checks checks={facts.checks} />
            </Row>
          )}
        </Facts>
      )}
      {facts.notes.map((n) => (
        <Note key={n}>{n}</Note>
      ))}
      {facts.parameters && (
        <div className="flex min-w-0 flex-col gap-1">
          <More open={open} onClick={() => setOpen(!open)}>
            {open ? "Hide its arguments" : "Show its arguments"}
          </More>
          {open && <TextBlock label="Arguments" text={facts.parameters} />}
        </div>
      )}
    </div>
  );
}
