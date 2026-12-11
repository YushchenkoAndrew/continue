import { ApplyState } from "core";
import { getUriPathBasename } from "core/util/uri";
import {
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { IdeMessengerContext } from "../../../../context/IdeMessenger";
import { useAppSelector } from "../../../../redux/hooks";
import { onRuntimeChange, peekRuntime } from "../../../../util/agentRuntime";
import {
  ReviewGroup,
  buildReview,
  groupStatusLabel,
  isTrivial,
  reviewOverview,
} from "../../../../util/diffReview";
import AcceptRejectDiffButtons from "../../../AcceptRejectDiffButtons";
import FileIcon from "../../../FileIcon";

interface PendingApplyStatesToolbarProps {
  pendingApplyStates: ApplyState[];
}

const CHECK_MS = 2000;

/** Re-renders when the runtime state of this session changes (it is mutated in place). */
function useRuntimeRevision(sessionId: string): number {
  return useSyncExternalStore(
    (cb) => onRuntimeChange(() => cb()),
    () => peekRuntime(sessionId)?.rev ?? 0,
  );
}

/**
 * Files whose content on disk changed while their diff was open (the user, a formatter, git, another
 * tool). Only a notice: accepting and rejecting work exactly as before. Costs one stat call per
 * two seconds while a review is open.
 */
function useChangedDuringReview(states: ApplyState[]): Set<string> {
  const ideMessenger = useContext(IdeMessengerContext);
  const [changed, setChanged] = useState<Set<string>>(new Set());
  const baseline = useRef(new Map<string, number>());
  const key = states
    .map((s) => s.filepath ?? "")
    .sort()
    .join("|");

  useEffect(() => {
    const files = [
      ...new Set(states.map((s) => s.filepath).filter(Boolean) as string[]),
    ];
    // forget files whose review ended
    for (const f of [...baseline.current.keys()]) {
      if (!files.includes(f)) baseline.current.delete(f);
    }
    if (files.length === 0) {
      setChanged((prev) => (prev.size ? new Set() : prev));
      return;
    }
    let cancelled = false;
    const check = async () => {
      try {
        const stats = await ideMessenger.ide.getFileStats(files);
        if (cancelled) return;
        const now = new Set<string>();
        for (const f of files) {
          const m = stats[f]?.lastModified;
          if (m === undefined) continue;
          const first = baseline.current.get(f);
          if (first === undefined) baseline.current.set(f, m);
          else if (first !== m) now.add(f);
        }
        setChanged((prev) =>
          prev.size === now.size && [...now].every((f) => prev.has(f))
            ? prev
            : now,
        );
      } catch {
        /* a notice only */
      }
    };
    void check();
    const timer = setInterval(check, CHECK_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ideMessenger]);

  return changed;
}

function FileChip({ path }: { path: string }) {
  return (
    <span className="bg-badge flex min-w-0 max-w-[60%] items-center gap-1 truncate rounded pr-1 text-xs">
      <FileIcon filename={path} height="18px" width="18px" />
      <span className="truncate">{getUriPathBasename(path)}</span>
    </span>
  );
}

function GroupView({
  group,
  changed,
  externalFiles,
}: {
  group: ReviewGroup;
  changed: Set<string>;
  externalFiles: Set<string>;
}) {
  const allStates = group.files.flatMap((f) => f.states);
  const trivial = isTrivial(group);
  return (
    <div className="flex flex-col gap-1" data-testid="review-group">
      {!trivial && (
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 truncate text-xs font-medium">
            {group.title}
            <span className="text-lightgray ml-2 font-normal">
              {groupStatusLabel(group)}
            </span>
          </div>
          {group.files.length > 1 && (
            <AcceptRejectDiffButtons applyStates={allStates} />
          )}
        </div>
      )}
      {group.files.map((f) => {
        const warn = changed.has(f.path)
          ? "Changed on disk while you were reviewing it"
          : externalFiles.has(f.path)
            ? "Changed outside the agent since it last read this file"
            : "";
        return (
          <div
            key={`${f.path}|${f.edit?.op ?? ""}`}
            className="flex flex-col gap-0.5"
          >
            <div className="flex justify-between gap-3">
              {f.path && <FileChip path={f.path} />}
              <AcceptRejectDiffButtons applyStates={f.states} />
            </div>
            {(f.detail || !trivial) && (
              <div className="text-lightgray truncate pl-1 text-[11px]">
                Agent edit{f.detail ? ` · ${f.detail}` : ""}
                {f.edit?.stepNo ? ` · step ${f.edit.stepNo}` : ""}
              </div>
            )}
            {warn && (
              <div className="text-warning pl-1 text-[11px]">⚠ {warn}</div>
            )}
          </div>
        );
      })}
      {group.siblings.length > 0 && (
        <div className="text-lightgray flex flex-col pl-1 text-[11px]">
          {group.siblings.map((s, i) => (
            <span key={i} className="truncate">
              {s.label}:{" "}
              {s.queued
                ? "queued behind an earlier edit"
                : s.decision === "accepted"
                  ? "accepted"
                  : s.decision === "rejected"
                    ? "rejected"
                    : "failed"}
              {s.userModified ? " (then changed by you)" : ""}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export function PendingApplyStatesToolbar({
  pendingApplyStates,
}: PendingApplyStatesToolbarProps) {
  const sessionId = useAppSelector((state) => state.session.id);
  const revision = useRuntimeRevision(sessionId);
  const changed = useChangedDuringReview(pendingApplyStates);

  const groups = useMemo(
    () => buildReview(pendingApplyStates, peekRuntime(sessionId)),
    // the runtime is mutated in place: its revision is what says it changed
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pendingApplyStates, sessionId, revision],
  );
  const externalFiles = useMemo(() => {
    const rt = peekRuntime(sessionId);
    return new Set(
      pendingApplyStates
        .map((s) => s.filepath ?? "")
        .filter((p) =>
          rt?.files.some(
            (f) => f.external && p.replace(/^file:\/\//, "").endsWith(f.path),
          ),
        ),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingApplyStates, sessionId, revision]);

  const showOverview = groups.length > 1 || groups.some((g) => !isTrivial(g));

  return (
    <div className="flex flex-col gap-2">
      {showOverview && (
        <div className="text-lightgray text-[11px]">
          {reviewOverview(groups)}
        </div>
      )}
      {groups.map((g) => (
        <GroupView
          key={g.id}
          group={g}
          changed={changed}
          externalFiles={externalFiles}
        />
      ))}
    </div>
  );
}
