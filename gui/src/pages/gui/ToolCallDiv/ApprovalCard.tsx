import {
  ArrowDownTrayIcon,
  ArrowsRightLeftIcon,
  CircleStackIcon,
  DocumentPlusIcon,
  GlobeAltIcon,
  LinkIcon,
  PencilSquareIcon,
  PlayIcon,
  PuzzlePieceIcon,
  QueueListIcon,
  WrenchScrewdriverIcon,
} from "@heroicons/react/24/outline";
import type { ApplyState, ToolCallState } from "core";
import type {
  ExecutionPlan,
  FileChange,
  ShownCommand,
} from "core/tools/approval/plan";
import {
  ComponentType,
  ReactNode,
  SVGProps,
  useContext,
  useMemo,
  useState,
} from "react";
import { CapabilityDetails } from "../../../components/CapabilityDetails";
import { AccessBadge } from "../../../components/data/DataPanel";
import { FoundConnection } from "../../../components/data/FoundConnection";
import { useMainEditor } from "../../../components/mainInput/TipTapEditor";
import { Button } from "../../../components/ui";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import { useAppDispatch, useAppSelector } from "../../../redux/hooks";
import { cancelToolCall } from "../../../redux/slices/sessionSlice";
import { callToolById } from "../../../redux/thunks/callToolById";
import { cancelToolCallThunk } from "../../../redux/thunks/cancelToolCall";
import { planOf, Reason, reasonFor } from "../../../util/executionPlan";
import { editNotes } from "../../../util/proposedEdits";
import { readableArgs } from "../../../util/readableArgs";
import {
  Code,
  Facts,
  Files,
  MONO,
  More,
  Note,
  plural,
  Row,
  TextBlock,
} from "./approvalParts";
import { asNewFile, ChangeExcerpt } from "./ChangeExcerpt";
import FunctionSpecificToolCallDiv from "./FunctionSpecificToolCallDiv";

type Icon = ComponentType<SVGProps<SVGSVGElement>>;
type CommandPlan = Extract<ExecutionPlan, { shown: ShownCommand }>;

// ------------------------------------------------------------------ the shell

interface Action {
  text: string;
  onClick: () => void;
}

/**
 * One card for every question to the user: what is done, to what, why, with which effects, and the
 * answers. What stands in it differs by kind of action; where it stands does not.
 */
function Card({
  title,
  about,
  icon: Icon,
  kind,
  children,
  purpose,
  impact,
  more,
  approve,
  review,
  onReject,
}: {
  title: string;
  /** In a few words, next to the title. */
  about?: ReactNode;
  icon: Icon;
  kind: string;
  /** The target, and the facts that matter for this kind of action. */
  children: ReactNode;
  purpose: Reason;
  impact?: ReactNode;
  more?: ReactNode;
  approve: Action;
  review?: Action;
  onReject: () => void;
}) {
  const { mainEditor } = useMainEditor();
  // the buttons are gone with the answer: the keyboard goes on in the input
  const then = (act: () => void) => () => {
    act();
    mainEditor?.commands.focus();
  };
  const button = "my-0 px-2.5 py-1 text-xs";
  return (
    <section
      aria-label={`Approval needed: ${title}`}
      data-testid="approval-card"
      data-kind={kind}
      className="border-command-border flex min-w-0 max-w-full flex-col gap-2 rounded border border-solid p-2 text-xs"
    >
      <div className="flex min-w-0 items-start gap-1.5">
        <Icon className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <span
            className="text-foreground font-semibold"
            data-testid="tool-call-title"
          >
            {title}
          </span>
          {about && <span className="text-description"> · {about}</span>}
        </span>
        <span className="text-warning shrink-0">Awaiting approval</span>
      </div>
      {children}
      <Facts>
        <Row name="Purpose">
          <span className={purpose.from === "none" ? "text-description" : ""}>
            {purpose.text}
            {purpose.from === "plan" && (
              <span className="text-description"> (step of the plan)</span>
            )}
          </span>
        </Row>
        {impact && <Row name="Impact">{impact}</Row>}
      </Facts>
      {more}
      {/* no on the left, yes on the right, with room between them */}
      <div className="border-command-border -mx-2 flex flex-wrap items-center gap-2 border-0 border-t border-solid px-2 pt-2">
        <Button
          variant="ghost"
          size="sm"
          className={`${button} border-description border border-solid`}
          onClick={then(onReject)}
        >
          Reject
        </Button>
        <span className="flex-1" />
        {review && (
          <Button
            variant="outline"
            size="sm"
            className={button}
            onClick={review.onClick}
          >
            {review.text}
          </Button>
        )}
        <Button
          variant="primary"
          size="sm"
          className={`${button} font-medium`}
          onClick={then(approve.onClick)}
        >
          {approve.text}
        </Button>
      </div>
    </section>
  );
}

function usePurpose(
  call: ToolCallState,
  kind: Parameters<typeof reasonFor>[2],
) {
  const history = useAppSelector((s) => s.session.history);
  return useMemo(() => reasonFor(history, call, kind), [history, call, kind]);
}

function Impact({
  shown,
  unknown,
}: {
  shown: ExecutionPlan["shown"];
  unknown: string;
}) {
  return (
    <ul className="m-0 list-none p-0">
      {shown.effects.map((e) => (
        <li key={e}>{e}</li>
      ))}
      {!shown.effectsKnown && <li className="text-description">{unknown}</li>}
    </ul>
  );
}

// ------------------------------------------------------------------ commands

const isCommand = (plan: ExecutionPlan): plan is CommandPlan =>
  "command" in plan.shown;

/** The command as in a terminal: where, what, and the scripts of the project that it starts. */
function CommandText({ plan }: { plan: CommandPlan }) {
  const { shown } = plan;
  const branch = plan.kind === "git" ? plan.shown.git.branch : undefined;
  return (
    <TextBlock
      label="Command"
      testId="approval-command"
      text={shown.command}
      exact={plan.run.by === "shell" ? plan.run.command : plan.run.label}
      masked={shown.masked}
      before={
        <div
          className={`text-description min-w-0 [overflow-wrap:anywhere] ${MONO}`}
        >
          <span className="sr-only">Directory: </span>
          {shown.cwd}
          {branch && (
            <>
              {" "}
              <span className="sr-only">Branch: </span>
              <span className="text-link">({branch})</span>
            </>
          )}
        </div>
      }
      after={
        !!shown.scripts?.length && (
          <ul
            aria-label="Scripts of the project that it runs"
            className={`text-description m-0 min-w-0 list-none p-0 ${MONO}`}
          >
            {shown.scripts.map((x) => (
              <li key={x.name} className="[overflow-wrap:anywhere]">
                {"> "}
                <span className="text-foreground">{x.name}</span>
                {x.when && ` (${x.when})`}: {x.text}
              </li>
            ))}
          </ul>
        )
      }
    />
  );
}

/** What the command itself does not say, or says in the middle of a long line. */
function CommandFacts({ plan }: { plan: CommandPlan }) {
  const { shown } = plan;
  const targets = "targets" in shown ? shown.targets : undefined;
  return (
    <Facts>
      {!!targets?.length && (
        <Row name={targets.length === 1 ? "Target" : "Targets"}>
          <Files files={targets.map((path) => ({ path }))} />
        </Row>
      )}
      {plan.kind === "tests" && plan.shown.filter && (
        <Row name="Filter">
          <Code>{plan.shown.filter}</Code>
        </Row>
      )}
      {plan.kind === "install" && (
        <Row name="Packages">
          {plan.shown.install.packages.length === 0
            ? "All that the project asks for"
            : plan.shown.install.packages.map((p) => (
                <div key={p.name}>
                  <span aria-hidden className={`text-success ${MONO}`}>
                    {"+ "}
                  </span>
                  <Code>{p.version ? `${p.name}@${p.version}` : p.name}</Code>
                  {!p.version && (
                    <span className="text-description">
                      {" "}
                      (version not given)
                    </span>
                  )}
                </div>
              ))}
        </Row>
      )}
      {plan.kind === "git" && (
        <>
          {plan.shown.git.message &&
            !shown.command.includes(plan.shown.git.message) && (
              <Row name="Message">
                <span className="whitespace-pre-wrap">
                  {plan.shown.git.message}
                </span>
              </Row>
            )}
          {!!plan.shown.git.files?.length && (
            <Row name="Files">
              <Files files={plan.shown.git.files} letters />
            </Row>
          )}
        </>
      )}
    </Facts>
  );
}

/** Next to the title: with what, or how much of it. */
function aboutPlan(plan: ExecutionPlan): string | undefined {
  switch (plan.kind) {
    case "tests":
      return `${plan.shown.runner} · ${plan.shown.scope}`;
    case "install":
      return `${plan.shown.install.manager}${plan.shown.install.dev ? " · development dependency" : ""}`;
    case "git":
      return plan.shown.git.actions.join(", ");
    case "create":
      return plan.shown.lines ? plural(plan.shown.lines, "line") : "empty";
    case "connection":
      return plan.shown.connection.environment === "Unknown"
        ? undefined
        : `${plan.shown.connection.environment} (inferred)`;
    case "database":
      return plan.shown.database.statements.length > 1
        ? plural(plan.shown.database.statements.length, "statement")
        : undefined;
    default:
      return undefined;
  }
}

function CommandMore({ plan }: { plan: CommandPlan }) {
  const [open, setOpen] = useState(false);
  const { shown, run } = plan;
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <More open={open} onClick={() => setOpen(!open)}>
        {open ? "Hide details" : "More details"}
      </More>
      {open && (
        <Facts>
          {plan.kind === "tests" && plan.shown.project && (
            <Row name="Package">{plan.shown.project}</Row>
          )}
          {plan.kind === "tests" && plan.shown.config && (
            <Row name="Config">
              <Code>{plan.shown.config}</Code>
            </Row>
          )}
          <Row name="Full path">
            <Code>{run.cwd}</Code>
          </Row>
          {!!shown.env?.length && (
            <Row name="Added">
              <Code>{shown.env.join(" ")}</Code>
            </Row>
          )}
        </Facts>
      )}
    </div>
  );
}

const Notes = ({ notes }: { notes: readonly string[] }) =>
  notes.map((n) => <Note key={n}>{n}</Note>);

/** Where, and each statement as it will run: the text, its values, how many rows. */
function DatabaseChange({
  plan,
}: {
  plan: Extract<ExecutionPlan, { kind: "database" }>;
}) {
  const { connection, server, address, statements } = plan.shown.database;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Facts>
        <Row name="Database">
          <span className="font-medium">{connection}</span>
          <span className="text-description"> · {server}</span>
        </Row>
        <Row name="At">
          <Code>{address}</Code>
        </Row>
      </Facts>
      {statements.map((s, i) => (
        <div key={i} className="flex min-w-0 flex-col gap-1">
          <div>
            {statements.length > 1 && (
              <span className="text-description">{i + 1}. </span>
            )}
            <span className="font-medium">{s.what}</span>
            {s.rows && (
              <span className="text-description">
                {" · "}
                {s.rows.exact ? "" : "about "}
                {plural(s.rows.n, "row")}
                {s.rows.exact ? "" : " (estimate)"}
              </span>
            )}
          </div>
          <TextBlock label="SQL" text={s.sql} testId="approval-sql" />
          {s.values.length > 0 && (
            <Facts>
              <Row name="Values">
                {s.values.map((v, k) => (
                  <div key={k}>
                    <span className="text-description">{k + 1}: </span>
                    <Code>{v}</Code>
                  </div>
                ))}
              </Row>
            </Facts>
          )}
          <Notes notes={s.warnings} />
        </div>
      ))}
    </div>
  );
}

function ConnectionDetails({
  plan,
}: {
  plan: Extract<ExecutionPlan, { kind: "connection" }>;
}) {
  const { connection: c } = plan.shown;
  return (
    <div
      className="flex min-w-0 flex-col gap-1.5"
      data-testid="approval-connection"
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-2">
        <span className="font-medium [overflow-wrap:anywhere]">{c.as}</span>
        <AccessBadge write={false} />
      </div>
      <FoundConnection c={c} />
      <Notes notes={[...c.warnings, ...c.notes]} />
    </div>
  );
}

function RequestDetails({
  plan,
}: {
  plan: Extract<ExecutionPlan, { kind: "request" }>;
}) {
  const { method, url, headers, body, local } = plan.shown.request;
  return (
    <div
      className="flex min-w-0 flex-col gap-1.5"
      data-testid="approval-request"
    >
      <TextBlock
        label="Request"
        text={`${method} ${url}`}
        testId="approval-url"
      />
      <Facts>
        <Row name="Goes to">
          {local ? "This computer" : "A server on the network"}
        </Row>
        {headers.length > 0 && (
          <Row name="Headers">
            {headers.map((h) => (
              <div key={h.name}>
                <span className="text-description">{h.name}: </span>
                <Code>{h.value}</Code>
              </div>
            ))}
          </Row>
        )}
      </Facts>
      {body !== undefined && (
        <TextBlock label="Body" text={body} testId="approval-body" />
      )}
    </div>
  );
}

/** What was run, below a call that is over. */
export function PlanDetails({ plan }: { plan: ExecutionPlan }) {
  if (plan.kind === "database") return <DatabaseChange plan={plan} />;
  if (plan.kind === "connection") return <ConnectionDetails plan={plan} />;
  if (plan.kind === "request") return <RequestDetails plan={plan} />;
  if (!isCommand(plan)) return null;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <CommandText plan={plan} />
      <CommandFacts plan={plan} />
      <Notes notes={plan.shown.notes} />
      <CommandMore plan={plan} />
    </div>
  );
}

const PLAN_ICON: Record<ExecutionPlan["kind"], Icon> = {
  tests: PlayIcon,
  checks: PlayIcon,
  shell: PlayIcon,
  log: PlayIcon,
  git: ArrowsRightLeftIcon,
  install: ArrowDownTrayIcon,
  create: DocumentPlusIcon,
  capability: PuzzlePieceIcon,
  workflow: QueueListIcon,
  database: CircleStackIcon,
  connection: LinkIcon,
  request: GlobeAltIcon,
  export: DocumentPlusIcon,
};

/**
 * An action that core has described. The approval names that description, so nothing else can run
 * (core/tools/approval).
 */
function PlanCard({
  call,
  plan,
}: {
  call: ToolCallState;
  plan: ExecutionPlan;
}) {
  const dispatch = useAppDispatch();
  const { ide } = useContext(IdeMessengerContext);
  const purpose = usePurpose(call, plan.kind);
  const { toolCallId } = call;

  const messenger = useContext(IdeMessengerContext);
  const facts = "capability" in plan.shown ? plan.shown.capability : undefined;
  const main = facts?.files.find((f) => f.op !== "delete");
  const review: Action | undefined = main
    ? {
        text: "Review source",
        onClick: () =>
          facts!.files
            .filter((f) => f.op !== "delete")
            .slice(0, 6)
            .reverse() // the main file is the last to open, and in front
            .forEach((f) => messenger.post("openFile", { path: f.uri })),
      }
    : plan.kind === "create"
      ? {
          text: "Preview file",
          onClick: () =>
            void ide.showVirtualFile(
              `New file ${plan.shown.path}`,
              String(call.parsedArgs?.contents ?? ""),
            ),
        }
      : plan.kind === "git" && plan.shown.git.review
        ? {
            text: "Review changes",
            onClick: () =>
              void ide
                .getDiff(true)
                .then((d) =>
                  ide.showVirtualFile(
                    "Changes that are not committed",
                    d.join("\n") || "There are none.",
                  ),
                ),
          }
        : undefined;
  return (
    <Card
      title={plan.title}
      about={aboutPlan(plan)}
      icon={PLAN_ICON[plan.kind]}
      kind={plan.kind}
      purpose={purpose}
      impact={
        <Impact
          shown={plan.shown}
          unknown={
            plan.kind === "tests"
              ? "Side effects not fully known: tests can run any code of the project."
              : "Side effects not fully known."
          }
        />
      }
      more={isCommand(plan) && <CommandMore plan={plan} />}
      approve={{
        text: plan.approve,
        onClick: () =>
          void dispatch(callToolById({ toolCallId, planId: plan.id })),
      }}
      review={review}
      onReject={() => void dispatch(cancelToolCallThunk({ toolCallId }))}
    >
      {call.processedArgs?.planChanged && (
        <div role="status">
          <Note>
            This is not what was shown before: something it depends on has
            changed since. Nothing was run. Please check it again.
          </Note>
        </div>
      )}
      {isCommand(plan) && (
        <>
          <CommandText plan={plan} />
          <CommandFacts plan={plan} />
        </>
      )}
      {facts && <CapabilityDetails facts={facts} />}
      {plan.kind === "database" && <DatabaseChange plan={plan} />}
      {plan.kind === "connection" && <ConnectionDetails plan={plan} />}
      {plan.kind === "request" && <RequestDetails plan={plan} />}
      {plan.kind === "export" && (
        <Facts>
          <Row name="File">
            <Code>{plan.shown.path}</Code>
          </Row>
          <Row name="Content">{plan.shown.what}</Row>
        </Facts>
      )}
      {plan.kind === "create" && (
        <ChangeExcerpt
          changes={[
            asNewFile(
              plan.shown.path,
              plan.run.uri,
              String(call.parsedArgs?.contents ?? ""),
            ),
          ]}
        />
      )}
      {!facts && <Notes notes={plan.shown.notes} />}
    </Card>
  );
}

// ------------------------------------------------------------------ edits

/** "3 files · 24 additions · 6 deletions", and what is more than a change of a file. */
function totals(changes: readonly FileChange[]): string {
  const count = (op: FileChange["op"]) =>
    changes.filter((c) => c.op === op).length;
  const known = changes.every((c) => c.added !== undefined);
  const sum = (k: "added" | "removed") =>
    changes.reduce((n, c) => n + (c[k] ?? 0), 0);
  return [
    plural(changes.length, "file"),
    count("create") && `${count("create")} new`,
    count("delete") && `${count("delete")} deleted`,
    count("rename") && `${count("rename")} renamed`,
    known && sum("added") > 0 && plural(sum("added"), "addition"),
    known && sum("removed") > 0 && plural(sum("removed"), "deletion"),
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * An edit the editor shows as a diff and has not applied. The proposal, the check that the file is
 * still the one it was made for, and the writing are the editor's; the card says what it is about
 * and carries the answer, bound to that one proposal (its stream, or its call).
 */
function EditCard({
  call,
  historyIndex,
  review: applyState,
}: {
  call: ToolCallState;
  historyIndex: number;
  /** The diff that is open in a file; without it, several files wait as one change. */
  review?: ApplyState;
}) {
  const dispatch = useAppDispatch();
  const messenger = useContext(IdeMessengerContext);
  const purpose = usePurpose(call, "edit");
  const changes = editNotes(call).proposal ?? [];
  const { toolCallId } = call;
  const only = changes.length === 1 ? changes[0] : undefined;
  const at = changes.find((c) => c.uri === applyState?.filepath) ?? only;
  const index = at ? changes.indexOf(at) : -1;

  const answer = (accept: boolean) => {
    if (!accept) dispatch(cancelToolCall({ toolCallId }));
    if (applyState)
      messenger.post(accept ? "acceptDiff" : "rejectDiff", {
        filepath: applyState.filepath ?? "",
        streamId: applyState.streamId,
      });
    else messenger.post("edit/decide", { toolCallId, accept });
  };
  const show = () => {
    if (!applyState) return messenger.post("edit/review", { toolCallId });
    const line = Math.max(0, (at?.line ?? 1) - 1);
    const uri = applyState.filepath ?? at?.uri;
    if (uri) void messenger.ide.showLines(uri, line, line);
  };
  const created = only?.op === "create";
  const [open, setOpen] = useState(false);
  // only the editor knows what comes out of it: what the agent sent is shown instead
  const inChat = changes.every((c) => !c.hunks);
  return (
    <Card
      title={
        created
          ? "Create file"
          : changes.length > 1
            ? "Modify files"
            : "Edit file"
      }
      about={changes.length > 0 && totals(changes)}
      icon={created ? DocumentPlusIcon : PencilSquareIcon}
      kind="edit"
      purpose={purpose}
      approve={{ text: "Accept", onClick: () => answer(true) }}
      review={{
        text:
          changes.length > 1 && !applyState ? "Review changes" : "Review diff",
        onClick: show,
      }}
      onReject={() => answer(false)}
      more={
        inChat && (
          <div className="flex min-w-0 flex-col gap-1">
            <More open={open} onClick={() => setOpen(!open)}>
              {open ? "Hide what the agent sent" : "Show what the agent sent"}
            </More>
            {open && (
              <FunctionSpecificToolCallDiv
                toolCallState={call}
                historyIndex={historyIndex}
              />
            )}
          </div>
        )
      }
    >
      {changes.length > 0 ? (
        <ChangeExcerpt
          changes={changes}
          now={applyState && changes.length > 1 ? at?.uri : undefined}
        />
      ) : (
        <Files
          files={[{ path: applyState?.filepath?.split("/").pop() ?? "" }]}
        />
      )}
      {applyState && changes.length > 1 && index >= 0 && (
        <Note>
          The files are decided one after the other. This is {index + 1} of{" "}
          {changes.length}: {changes[index].path}
        </Note>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ anything else

function OtherCard({ call }: { call: ToolCallState }) {
  const dispatch = useAppDispatch();
  const purpose = usePurpose(call, "other");
  const { toolCallId, tool } = call;
  const args = useMemo(() => readableArgs(call.parsedArgs), [call.parsedArgs]);
  const name = tool?.displayTitle || call.toolCall.function.name;
  return (
    <Card
      title={tool?.group === "Built-In" ? name : `Use tool: ${name}`}
      icon={WrenchScrewdriverIcon}
      kind="other"
      purpose={purpose}
      impact={
        <span className="text-description">
          {tool?.readonly
            ? "The tool says that it only reads."
            : "Not known: the tool does not say what it changes."}
        </span>
      }
      approve={{
        text: "Approve",
        onClick: () => void dispatch(callToolById({ toolCallId })),
      }}
      onReject={() => void dispatch(cancelToolCallThunk({ toolCallId }))}
    >
      {args.map((a) =>
        a.text.length > 200 || a.text.split("\n").length > 6 ? (
          <div key={a.name} className="flex min-w-0 flex-col gap-0.5">
            <span className="text-description">{a.name}</span>
            <TextBlock label={a.name} text={a.text} />
          </div>
        ) : (
          <Facts key={a.name}>
            <Row name={a.name}>
              <span className={`whitespace-pre-wrap ${MONO}`}>{a.text}</span>
            </Row>
          </Facts>
        ),
      )}
      {args.length === 0 && (
        <div className="text-description">It gets no arguments.</div>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ which one

export type Waiting =
  | { for: "plan"; plan: ExecutionPlan }
  | { for: "edit"; review?: ApplyState }
  | { for: "other" };

export function ApprovalCard({
  call,
  historyIndex,
  waiting,
}: {
  call: ToolCallState;
  historyIndex: number;
  waiting: Waiting;
}) {
  switch (waiting.for) {
    case "plan":
      return <PlanCard call={call} plan={waiting.plan} />;
    case "edit":
      return (
        <EditCard
          call={call}
          historyIndex={historyIndex}
          review={waiting.review}
        />
      );
    default:
      return <OtherCard call={call} />;
  }
}
