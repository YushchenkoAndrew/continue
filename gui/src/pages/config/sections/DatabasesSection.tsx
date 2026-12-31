import type { FoundConfig } from "core/database/config/types";
import type {
  DatabaseInfo,
  DatabaseLimits,
  DatabaseProfile,
  QueryRecord,
  TableSummary,
} from "core/database/types";
import {
  FormEvent,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useState,
} from "react";
import { AccessBadge } from "../../../components/data/DataPanel";
import {
  FoundConnection,
  kindOf,
} from "../../../components/data/FoundConnection";
import { Button, Card, EmptyState } from "../../../components/ui";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import { ConfigHeader } from "../components/ConfigHeader";

const link =
  "text-description hover:text-foreground cursor-pointer border-none bg-transparent p-0 text-xs underline disabled:cursor-default disabled:opacity-50";
const field =
  "bg-input text-input-foreground border-input-border box-border w-full min-w-0 rounded border border-solid px-2 py-1 text-xs";
const DOT: Record<DatabaseInfo["status"], string> = {
  connected: "bg-success",
  "not-connected": "bg-description-muted",
  error: "bg-error",
};
const STATUS: Record<DatabaseInfo["status"], string> = {
  connected: "Connected",
  "not-connected": "Not connected",
  error: "Could not connect",
};
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** What the core answers, or its error as one. */
function useCore() {
  const m = useContext(IdeMessengerContext);
  return useCallback(
    async (type: string, data?: unknown): Promise<any> => {
      const r = await m.request(type as any, data as any);
      if (r.status !== "success") throw new Error(r.error);
      return r.content;
    },
    [m],
  );
}

function Field({
  name,
  hint,
  children,
}: {
  name: string;
  hint?: string;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <label htmlFor={id} className="text-description text-xs">
        {name}
      </label>
      {children(id)}
      {hint && <span className="text-description text-2xs">{hint}</span>}
    </div>
  );
}

type Draft = Partial<DatabaseProfile>;

function ConnectionForm({
  given,
  draft,
  onDone,
}: {
  given?: DatabaseInfo;
  /** What is known already. */
  draft?: Draft;
  onDone: (saved: boolean) => void;
}) {
  const core = useCore();
  const [p, setP] = useState<Draft>(
    given ??
      draft ?? {
        kind: "postgres",
        access: "read",
        port: 5432,
        ssl: "verify",
      },
  );
  const [password, setPassword] = useState("");
  const [here, setHere] = useState(given ? !!given.workspace : true);
  const [state, setState] = useState<{ ok?: boolean; text: string }>();
  const [busy, setBusy] = useState(false);
  const set = (o: Draft) => {
    setState(undefined);
    setP({ ...p, ...o });
  };
  const text =
    (k: "name" | "host" | "database" | "user" | "file" | "caFile") =>
    (id: string) => (
      <input
        id={id}
        className={field}
        autoComplete="off"
        spellCheck={false}
        value={p[k] ?? ""}
        onChange={(e) => set({ [k]: e.target.value })}
      />
    );
  // nothing typed: the one that is stored stays
  const secret = password === "" ? undefined : password;
  const run = async (job: () => Promise<void>) => {
    setBusy(true);
    try {
      await job();
    } catch (e) {
      setState({ ok: false, text: message(e) });
    } finally {
      setBusy(false);
    }
  };
  const test = () =>
    run(async () => {
      const server = await core("db/test", { profile: p, password: secret });
      setState({ ok: true, text: `It works: ${server}` });
    });
  const save = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await core("db/save", { profile: p, password: secret, here });
      onDone(true);
    });
  };
  return (
    <form
      onSubmit={save}
      aria-label={given ? `Edit ${given.name}` : "New connection"}
      className="border-command-border flex min-w-0 flex-col gap-2 rounded border border-solid p-2 text-xs"
    >
      <div className="flex min-w-0 flex-wrap gap-2 [&>*]:min-w-[8rem] [&>*]:flex-1">
        <Field name="Name">{text("name")}</Field>
        <Field name="Kind">
          {(id) => (
            <select
              id={id}
              className={field}
              value={p.kind}
              onChange={(e) => set({ kind: e.target.value as any })}
            >
              <option value="postgres">PostgreSQL</option>
              <option value="sqlite">SQLite</option>
            </select>
          )}
        </Field>
      </div>
      {p.kind === "sqlite" ? (
        <Field
          name="File"
          hint="With its whole path. It is never created by connecting to it."
        >
          {text("file")}
        </Field>
      ) : (
        <>
          <div className="flex min-w-0 flex-wrap gap-2 [&>*]:min-w-[6rem] [&>*]:flex-1">
            <Field name="Host">{text("host")}</Field>
            <Field name="Port">
              {(id) => (
                <input
                  id={id}
                  type="number"
                  className={field}
                  value={p.port ?? ""}
                  onChange={(e) =>
                    set({ port: Number(e.target.value) || undefined })
                  }
                />
              )}
            </Field>
            <Field name="Database">{text("database")}</Field>
          </div>
          <div className="flex min-w-0 flex-wrap gap-2 [&>*]:min-w-[8rem] [&>*]:flex-1">
            <Field name="User">{text("user")}</Field>
            <Field name="Password">
              {(id) => (
                <input
                  id={id}
                  type="password"
                  autoComplete="new-password"
                  className={field}
                  placeholder={
                    given?.hasPassword ? "stored; type to replace" : ""
                  }
                  value={password}
                  onChange={(e) => {
                    setState(undefined);
                    setPassword(e.target.value);
                  }}
                />
              )}
            </Field>
          </div>
          <div className="flex min-w-0 flex-wrap gap-2 [&>*]:min-w-[8rem] [&>*]:flex-1">
            <Field name="Encryption (SSL)">
              {(id) => (
                <select
                  id={id}
                  className={field}
                  value={p.ssl ?? "verify"}
                  onChange={(e) => set({ ssl: e.target.value as any })}
                >
                  <option value="verify">On, and check the certificate</option>
                  <option value="require">On, any certificate</option>
                  <option value="off">Off (for this computer)</option>
                </select>
              )}
            </Field>
            {(p.ssl ?? "verify") === "verify" && (
              <Field name="Certificate file (optional)">{text("caFile")}</Field>
            )}
          </div>
          <div className="text-description">
            Best with a user of the database that can only read: that is the one
            limit nothing here can get around.
          </div>
        </>
      )}
      <label className="flex items-start gap-1.5">
        <input
          type="checkbox"
          className="m-0 mt-0.5"
          checked={p.access === "write"}
          onChange={(e) => set({ access: e.target.checked ? "write" : "read" })}
        />
        <span>
          Allow the agent to propose changes. You see and approve each one; it
          never runs by itself.
        </span>
      </label>
      <label className="flex items-start gap-1.5">
        <input
          type="checkbox"
          className="m-0 mt-0.5"
          checked={here}
          onChange={(e) => setHere(e.target.checked)}
        />
        <span>Only in this workspace</span>
      </label>
      {state && (
        <div
          role={state.ok ? "status" : "alert"}
          className={`[overflow-wrap:anywhere] ${state.ok ? "text-success" : "text-error"}`}
        >
          {state.text}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => onDone(false)}
        >
          Cancel
        </Button>
        <span className="flex-1" />
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => void test()}
        >
          Test
        </Button>
        <Button type="submit" size="sm" disabled={busy}>
          Save
        </Button>
      </div>
    </form>
  );
}

const FIRST_TABLES = 30;

/** Schemas, tables, and what a table looks like; read from the catalog when it is opened. */
function Browser({ id }: { id: string }) {
  const core = useCore();
  const [tables, setTables] = useState<TableSummary[]>();
  const [error, setError] = useState<string>();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<{ key: string; text?: string }>();
  useEffect(() => {
    core("db/tables", { id }).then(setTables, (e) => setError(message(e)));
  }, [core, id]);
  if (error) return <div className="text-error">{error}</div>;
  if (!tables) return <div className="text-description">Loading…</div>;
  const nameOf = (t: TableSummary) =>
    t.schema && t.schema !== "main" ? `${t.schema}.${t.name}` : t.name;
  const found = tables.filter((t) =>
    nameOf(t).toLowerCase().includes(query.trim().toLowerCase()),
  );
  const toggle = async (t: TableSummary) => {
    const key = nameOf(t);
    if (open?.key === key) return setOpen(undefined);
    setOpen({ key });
    const text = await core("db/table", {
      id,
      schema: t.schema,
      name: t.name,
    }).catch(message);
    setOpen((o) => (o?.key === key ? { key, text } : o));
  };
  return (
    <div className="flex min-w-0 flex-col gap-1" data-testid="db-browser">
      {tables.length > 8 && (
        <input
          aria-label="Search tables"
          placeholder="Search tables"
          className={field}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      )}
      {found.length === 0 && (
        <div className="text-description">
          {tables.length === 0 ? "There are no tables." : "No table fits."}
        </div>
      )}
      <ul className="m-0 max-h-72 min-w-0 list-none overflow-y-auto p-0">
        {found.slice(0, FIRST_TABLES).map((t) => {
          const key = nameOf(t);
          return (
            <li key={key} className="min-w-0">
              <button
                type="button"
                aria-expanded={open?.key === key}
                onClick={() => void toggle(t)}
                className="hover:text-foreground text-foreground flex w-full min-w-0 cursor-pointer items-baseline gap-2 border-none bg-transparent p-0 py-0.5 text-left text-xs"
              >
                <code className="min-w-0 !bg-transparent !p-0 [overflow-wrap:anywhere]">
                  {key}
                </code>
                <span className="text-description">
                  {t.kind === "table" ? "" : `${t.kind} · `}
                  {t.count
                    ? `${t.count.exact ? "" : "about "}${t.count.n.toLocaleString("en")} rows · `
                    : ""}
                  {t.columns} columns
                </span>
              </button>
              {open?.key === key && (
                <pre className="bg-editor border-command-border m-0 my-1 max-h-60 overflow-auto whitespace-pre-wrap rounded border border-solid p-2 text-xs">
                  {open.text ?? "Loading…"}
                </pre>
              )}
            </li>
          );
        })}
      </ul>
      {found.length > FIRST_TABLES && (
        <div className="text-description">
          {found.length - FIRST_TABLES} more: search for them.
        </div>
      )}
    </div>
  );
}

function ConnectionRow({
  d,
  busy,
  act,
  onEdit,
}: {
  d: DatabaseInfo;
  busy: boolean;
  act: (type: string, data: unknown) => Promise<void>;
  onEdit: () => void;
}) {
  const [browse, setBrowse] = useState(false);
  const [sure, setSure] = useState(false);
  const { id } = d;
  const connected = d.status === "connected";
  const own = id.startsWith("file-");
  return (
    <div
      className="flex min-w-0 flex-col gap-1 py-1 text-xs"
      data-testid="db-connection"
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className={`h-2 w-2 shrink-0 rounded-full ${DOT[d.status]}`} />
        <span className="font-medium [overflow-wrap:anywhere]">{d.name}</span>
        <span className="text-description">
          {d.kind === "postgres" ? "PostgreSQL" : "SQLite"} · {STATUS[d.status]}
          {d.active ? " · active" : ""}
        </span>
        <AccessBadge write={d.access === "write"} />
      </div>
      <div className="text-description pl-4 [overflow-wrap:anywhere]">
        {d.kind === "sqlite"
          ? d.file
          : `${d.user}@${d.host}:${d.port ?? 5432}${d.database ? `/${d.database}` : ""}`}
        {" · "}
        {own
          ? "opened in the chat, until the window closes"
          : d.workspace
            ? "this workspace"
            : "all workspaces"}
        {d.source && <> · from {d.source.config}</>}
        {d.server && (
          <>
            {" · "}
            {d.server}
          </>
        )}
      </div>
      {d.error && (
        <div className="text-error pl-4 [overflow-wrap:anywhere]">
          {d.error}
        </div>
      )}
      <div className="flex flex-wrap gap-3 pl-4">
        <button
          className={link}
          disabled={busy}
          onClick={() =>
            void act(connected ? "db/disconnect" : "db/connect", { id })
          }
        >
          {connected ? "Disconnect" : "Connect"}
        </button>
        {connected && !d.active && (
          <button
            className={link}
            disabled={busy}
            onClick={() => void act("db/use", { id })}
          >
            Make active
          </button>
        )}
        {connected && (
          <button
            className={link}
            aria-expanded={browse}
            onClick={() => setBrowse(!browse)}
          >
            {browse ? "Hide tables" : "Tables"}
          </button>
        )}
        {!own && (
          <button className={link} onClick={onEdit}>
            Edit
          </button>
        )}
        {sure ? (
          <>
            <button
              className={`${link} text-error`}
              onClick={() => void act("db/remove", { id })}
            >
              Yes, remove it{d.hasPassword ? " and its password" : ""}
            </button>
            <button className={link} onClick={() => setSure(false)}>
              Keep it
            </button>
          </>
        ) : (
          <button className={link} onClick={() => setSure(true)}>
            Remove
          </button>
        )}
      </div>
      {browse && connected && (
        <div className="pl-4">
          <Browser id={id} />
        </div>
      )}
    </div>
  );
}

const STATE: Record<QueryRecord["state"], string> = {
  running: "text-foreground",
  done: "text-description",
  failed: "text-error",
  cancelled: "text-description",
  "timed out": "text-warning",
};

function History({
  list,
  onCancel,
}: {
  list: QueryRecord[];
  onCancel: (id: string) => void;
}) {
  if (list.length === 0) return <EmptyState message="No query has run yet." />;
  return (
    <ul className="m-0 max-h-80 min-w-0 list-none overflow-y-auto p-0">
      {list.slice(0, 50).map((q) => (
        <li key={q.id} className="min-w-0 py-1 text-xs">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
            <span className={STATE[q.state]}>{q.state}</span>
            <span className="text-description">
              {[
                q.connection,
                q.ms !== undefined && `${q.ms} ms`,
                q.rows !== undefined &&
                  `${q.rows} ${q.rows === 1 ? "row" : "rows"}`,
                new Date(q.at).toLocaleTimeString(),
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
            {q.write && <AccessBadge write />}
            {q.state === "running" && (
              <button className={link} onClick={() => onCancel(q.id)}>
                Stop
              </button>
            )}
          </div>
          <code
            className="line-clamp-2 !bg-transparent !p-0 [overflow-wrap:anywhere]"
            title={q.sql}
          >
            {q.sql}
          </code>
          {q.error && (
            <div className="text-error [overflow-wrap:anywhere]">{q.error}</div>
          )}
        </li>
      ))}
    </ul>
  );
}

type Found = FoundConfig & { token?: string };

/** What the project is configured for. The files are read when the user asks for it, not before. */
function InThisProject({
  onConnected,
  onEnter,
}: {
  onConnected: () => void;
  onEnter: (draft: Draft) => void;
}) {
  const core = useCore();
  const [found, setFound] = useState<Found[]>();
  const [notes, setNotes] = useState<string[]>([]);
  const [open, setOpen] = useState<string>();
  const [error, setError] = useState<{ name?: string; text: string }>();
  const [busy, setBusy] = useState(false);
  const run = async (name: string | undefined, job: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await job();
    } catch (e) {
      setError({ name, text: message(e) });
    } finally {
      setBusy(false);
    }
  };
  const look = async () => {
    const r = await core("db/found");
    setFound(r.found);
    setNotes(r.notes);
  };
  const failed = (name?: string) =>
    error &&
    error.name === name && (
      <div role="alert" className="text-error [overflow-wrap:anywhere]">
        {error.text}
      </div>
    );
  return (
    <Card>
      <div
        className="flex min-w-0 flex-col gap-1 text-xs"
        data-testid="db-found"
      >
        {!found && (
          <div className="text-description">
            Looks for .env files and the configuration of common libraries.
            Nothing is run or connected to, and passwords are not shown.
          </div>
        )}
        {found?.length === 0 && (
          <div className="text-description">
            No database configuration was found in this project.
          </div>
        )}
        {found?.map((c) => (
          <div
            key={c.name}
            className="border-command-border flex min-w-0 flex-col gap-1 border-0 border-b border-solid py-1 last-of-type:border-none"
          >
            <button
              type="button"
              aria-expanded={open === c.name}
              onClick={() => setOpen(open === c.name ? undefined : c.name)}
              className="text-foreground flex w-full min-w-0 cursor-pointer flex-wrap items-baseline gap-x-2 border-none bg-transparent p-0 text-left text-xs"
            >
              <span className="font-medium [overflow-wrap:anywhere]">
                {c.name}
              </span>
              <span className="text-description">
                {[
                  kindOf(c),
                  c.environment === "Unknown"
                    ? "environment not known"
                    : c.environment,
                  FOUND[c.status],
                  c.saved && `set up as ${c.saved}`,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </button>
            {open === c.name && (
              <div className="flex min-w-0 flex-col gap-1 pl-4">
                {c.status !== "BLOCKED" && <FoundConnection c={c} />}
                {c.notes.map((n) => (
                  <div
                    key={n}
                    className="text-description [overflow-wrap:anywhere]"
                  >
                    {n}
                  </div>
                ))}
                {failed(c.name)}
                <div className="flex flex-wrap gap-3">
                  {c.token && !c.saved && (
                    <button
                      className={link}
                      disabled={busy}
                      onClick={() =>
                        void run(c.name, async () => {
                          await core("db/useFound", {
                            name: c.name,
                            token: c.token,
                          });
                          await look();
                          onConnected();
                        })
                      }
                    >
                      Connect, read-only
                    </button>
                  )}
                  {!c.token && c.kind && (
                    <button
                      className={link}
                      onClick={() =>
                        onEnter({
                          kind: c.kind,
                          access: "read",
                          host: c.host,
                          port: c.port ?? 5432,
                          database: c.database,
                          user: c.user,
                          ssl: c.ssl ?? "off",
                        })
                      }
                    >
                      Enter the rest
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        ))}
        {notes.map((n) => (
          <div key={n} className="text-description [overflow-wrap:anywhere]">
            {n}
          </div>
        ))}
        {failed()}
        <div>
          <button
            className={link}
            disabled={busy}
            onClick={() => void run(undefined, look)}
          >
            {found ? "Look again" : "Look in this project"}
          </button>
        </div>
      </div>
    </Card>
  );
}
const FOUND: Record<FoundConfig["status"], string> = {
  COMPLETE: "complete",
  INCOMPLETE: "incomplete",
  TEMPLATE: "an example",
  UNSUPPORTED: "not supported",
  INVALID: "cannot be used",
  BLOCKED: "not read",
};

const LIMITS: [keyof DatabaseLimits, string][] = [
  ["rows", "Rows of one answer"],
  ["seconds", "Seconds for one query"],
  ["saved", "Rows kept as a dataset"],
  ["concurrent", "Queries at the same time"],
  ["connections", "Open connections"],
];

/** The databases the user has set up, for all that the model cannot do itself. */
export function DatabasesSection() {
  const core = useCore();
  const [list, setList] = useState<DatabaseInfo[]>();
  const [limits, setLimits] = useState<DatabaseLimits>();
  const [history, setHistory] = useState<QueryRecord[]>([]);
  const [form, setForm] = useState<"new" | string>();
  const [draft, setDraft] = useState<Draft>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [r, h] = await Promise.all([core("db/list"), core("db/history")]);
      if (!r?.connections) return;
      setList(r.connections);
      setLimits((l) => l ?? r.limits);
      setHistory(h ?? []);
    } catch (e) {
      setError(message(e));
    }
  }, [core]);
  // the agent connects and queries as well while this is open
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 2000);
    return () => clearInterval(t);
  }, [load]);

  const act = async (type: string, data: unknown) => {
    setBusy(true);
    setError(undefined);
    try {
      await core(type, data);
    } catch (e) {
      // a failed connection stands in its own row
      if (type !== "db/connect") setError(message(e));
    } finally {
      setBusy(false);
      await load();
    }
  };
  const done = (saved: boolean) => {
    setForm(undefined);
    setDraft(undefined);
    if (saved) void load();
  };

  return (
    <div className="space-y-2" data-testid="databases">
      <ConfigHeader
        title="Databases"
        onAddClick={() => setForm("new")}
        addButtonTooltip="Add connection"
      />
      <div className="text-description px-2 text-xs">
        The agent reads from these with SQL when you ask it to; nothing is
        opened by itself. Passwords are kept encrypted by the editor and are
        never shown, not to the model either.
      </div>
      {error && (
        <div
          role="alert"
          className="text-error px-2 text-xs [overflow-wrap:anywhere]"
        >
          {error}
        </div>
      )}
      {form === "new" && (
        <ConnectionForm
          key={JSON.stringify(draft)}
          draft={draft}
          onDone={done}
        />
      )}
      {!(form === "new" && list?.length === 0) && (
        <Card>
          {list?.length === 0 && <EmptyState message="No connections yet." />}
          {list?.map((d) =>
            form === d.id ? (
              <ConnectionForm key={d.id} given={d} onDone={done} />
            ) : (
              <ConnectionRow
                key={d.id}
                d={d}
                busy={busy}
                act={act}
                onEdit={() => setForm(d.id)}
              />
            ),
          )}
        </Card>
      )}
      <ConfigHeader className="pr-2" title="In this project" variant="sm" />
      <InThisProject
        onConnected={() => void load()}
        onEnter={(d) => {
          setDraft(d);
          setForm("new");
        }}
      />
      <ConfigHeader className="pr-2" title="Queries" variant="sm" />
      <Card>
        <History
          list={history}
          onCancel={(id) => void act("db/cancel", { id })}
        />
      </Card>
      {limits && (
        <>
          <ConfigHeader className="pr-2" title="Limits" variant="sm" />
          <Card>
            <div className="flex flex-col gap-1.5">
              {LIMITS.map(([k, name]) => (
                <label
                  key={k}
                  className="flex items-center justify-between gap-2 text-xs"
                >
                  <span>{name}</span>
                  <input
                    type="number"
                    min={1}
                    className={`${field} !w-24 text-right`}
                    value={limits[k] || ""}
                    onChange={(e) =>
                      setLimits({ ...limits, [k]: Number(e.target.value) })
                    }
                    onBlur={() => void act("db/limits", limits)}
                  />
                </label>
              ))}
            </div>
          </Card>
        </>
      )}
    </div>
  );
}
