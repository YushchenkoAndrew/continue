import { ChevronRightIcon, SparklesIcon } from "@heroicons/react/24/outline";
import { ChatHistoryItem } from "core";
import { useEffect, useState } from "react";
import styled from "styled-components";

import { AnimatedEllipsis } from "../../AnimatedEllipsis";
import StyledMarkdownPreview from "../../StyledMarkdownPreview";

const MarkdownWrapper = styled.div`
  & > div > *:first-child {
    margin-top: 0 !important;
  }
  & > div > *:last-child {
    margin-bottom: 0 !important;
  }
`;

// How much of the stream the live preview looks at. The preview shows the newest two lines of
// it, so only the tail matters and a long reasoning trace costs nothing extra to render.
const PREVIEW_TAIL_CHARS = 400;

interface ThinkingBlockPeekProps {
  content: string;
  redactedThinking?: string;
  index: number;
  prevItem: ChatHistoryItem | null;
  inProgress?: boolean;
  signature?: string;
  tokens?: number;
  /** Timestamps reported by the provider's reasoning stream, when there are any. */
  startAt?: number;
  endAt?: number;
}

/**
 * The model's own reasoning, exactly as the provider streamed it, set apart from the answer by
 * a quiet accent. While it streams, the newest lines stay visible even when collapsed. When the
 * provider exposes no reasoning, nothing is shown here (the activity row covers that case).
 */
function ThinkingBlockPeek({
  content,
  redactedThinking,
  index,
  prevItem,
  inProgress,
  tokens,
  startAt,
  endAt,
}: ThinkingBlockPeekProps) {
  const [open, setOpen] = useState(false);
  const [startTime, setStartTime] = useState<number | null>(null);
  const [localElapsed, setLocalElapsed] = useState<number | undefined>();

  const duplicateRedactedThinkingBlock =
    prevItem &&
    prevItem.message.role === "thinking" &&
    redactedThinking &&
    prevItem.message.redactedThinking;

  useEffect(() => {
    if (inProgress) {
      setStartTime(Date.now());
      setLocalElapsed(undefined);
    } else if (startTime) {
      setLocalElapsed(Date.now() - startTime);
    }
  }, [inProgress]);

  if (duplicateRedactedThinkingBlock) return null;

  const elapsedMs =
    startAt && endAt && endAt >= startAt ? endAt - startAt : localElapsed;
  const elapsed =
    elapsedMs !== undefined && elapsedMs >= 100
      ? `${(elapsedMs / 1000).toFixed(1)}s`
      : "";

  const title = redactedThinking ? "Redacted thinking" : "Thinking";
  const tail =
    inProgress && !redactedThinking
      ? content.slice(-PREVIEW_TAIL_CHARS).trim()
      : "";

  return (
    <div className="thread-message">
      <div className="border-chat-border relative ml-[17px] mr-2 min-w-0 max-w-full border-0 border-l border-solid">
        <div className="relative min-w-0 max-w-full py-1 pl-4 pr-1 text-xs">
          <span
            aria-hidden
            className={`bg-chat-thinking absolute -left-[3.5px] top-[10px] h-[7px] w-[7px] rounded-full ${inProgress ? "ring-chat-border ring-2" : "opacity-60"}`}
          />
          <button
            type="button"
            className="text-chat-thinking flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 border-none bg-transparent p-0 text-left text-xs transition-opacity duration-200 hover:opacity-80"
            data-testid="thinking-block-peek"
            aria-expanded={open}
            aria-controls={`thinking-block-content-${index}`}
            onClick={() => setOpen(!open)}
          >
            <SparklesIcon className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="font-medium">
              {inProgress ? (
                <>
                  {title}
                  <AnimatedEllipsis />
                </>
              ) : (
                <>
                  {redactedThinking ? title : "Thought"}
                  {elapsed ? ` for ${elapsed}` : ""}
                  {tokens ? ` (${tokens} tokens)` : ""}
                </>
              )}
            </span>
            <ChevronRightIcon
              className={`h-3 w-3 shrink-0 opacity-70 transition-transform duration-200 ${open ? "rotate-90" : ""}`}
              aria-hidden
            />
          </button>

          {tail && !open && (
            <div
              className="text-description mt-0.5 h-[2.7em] overflow-hidden pl-5 italic leading-[1.35]"
              aria-live="off"
            >
              <div className="flex min-h-full flex-col justify-end whitespace-pre-wrap [overflow-wrap:anywhere]">
                {tail}
              </div>
            </div>
          )}

          <div
            id={`thinking-block-content-${index}`}
            className={`overflow-y-auto transition-all duration-300 ease-in-out ${
              open ? "mt-1.5 max-h-[40vh] opacity-100" : "max-h-0 opacity-0"
            }`}
          >
            {open &&
              (redactedThinking ? (
                <div className="text-description pl-5 italic">
                  Thinking content redacted due to safety reasons.
                </div>
              ) : (
                <MarkdownWrapper className="bg-chat-thinking-fill text-description ml-5 rounded-md py-1.5">
                  <StyledMarkdownPreview
                    isRenderingInStepContainer
                    useParentBackgroundColor
                    source={content}
                    itemIndex={index}
                    streaming={inProgress}
                  />
                </MarkdownWrapper>
              ))}
          </div>
        </div>
      </div>
    </div>
  );
}

export default ThinkingBlockPeek;
