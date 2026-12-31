import type { FoundConfig } from "core/database/config/types";
import { Code, Facts, Row } from "../../pages/gui/ToolCallDiv/approvalParts";

const SSL = {
  off: "Off",
  require: "On, any certificate",
  verify: "On, certificate checked",
};
export const kindOf = (c: FoundConfig) =>
  c.kind === "postgres"
    ? "PostgreSQL"
    : c.kind === "sqlite"
      ? "SQLite"
      : (c.other ?? "Kind not known");

/** What a configuration of the project leads to. Of the password only that there is one. */
export function FoundConnection({ c }: { c: Readonly<FoundConfig> }) {
  return (
    <Facts>
      <Row name="Type">{kindOf(c)}</Row>
      {c.host && (
        <Row name="Host">
          <Code>{`${c.host}:${c.port ?? 5432}`}</Code>
        </Row>
      )}
      {c.database && (
        <Row name="Database">
          <Code>{c.database}</Code>
        </Row>
      )}
      {c.user && (
        <Row name="User">
          <Code>{c.user}</Code>
        </Row>
      )}
      {c.kind === "postgres" && (
        <Row name="Password">
          {c.hasPassword ? "Available (hidden)" : "None"}
        </Row>
      )}
      {c.file && (
        <Row name="File">
          <Code>{c.file}</Code>
        </Row>
      )}
      {c.kind === "postgres" && c.ssl && (
        <Row name="Encryption">{SSL[c.ssl]}</Row>
      )}
      <Row name="Environment">
        {c.environment}
        {c.environment !== "Unknown" && (
          <span className="text-description"> (inferred)</span>
        )}
        {c.evidence.map((e) => (
          <div key={e} className="text-description">
            {e}
          </div>
        ))}
      </Row>
      <Row name="From">
        {c.sources.map((s) => (
          <div key={s}>
            <Code>{s}</Code>
          </div>
        ))}
      </Row>
    </Facts>
  );
}
