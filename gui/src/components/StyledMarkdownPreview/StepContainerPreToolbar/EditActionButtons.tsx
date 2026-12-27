import {
  ArrowPathRoundedSquareIcon,
  CodeBracketSquareIcon,
  DocumentCheckIcon,
  MapPinIcon,
} from "@heroicons/react/24/outline";
import { ToolTip } from "../../gui/Tooltip";
import HoverItem from "../../mainInput/InputToolbar/HoverItem";

interface IconActionProps {
  tooltip: string;
  onClick: () => void;
  children: React.ReactNode;
  testId?: string;
}

function IconAction({ tooltip, onClick, children, testId }: IconActionProps) {
  return (
    <HoverItem className="!p-0">
      <ToolTip place="top" content={tooltip}>
        <div
          data-testid={testId}
          className="text-lightgray flex cursor-pointer items-center border-none bg-transparent text-xs outline-none hover:brightness-125"
          onClick={onClick}
        >
          {children}
        </div>
      </ToolTip>
    </HoverItem>
  );
}

interface EditActionButtonsProps {
  onReplaceSelection: () => void;
  onSmartInsert: () => void;
  onReplaceSymbol: () => void;
}

/**
 * Placement actions of a code block next to "Insert at cursor": all of them go through the edit
 * engine, which previews the change and refuses to apply it over code that changed in between.
 */
export function EditActionButtons({
  onReplaceSelection,
  onSmartInsert,
  onReplaceSymbol,
}: EditActionButtonsProps) {
  return (
    <>
      <IconAction
        tooltip="Replace Selection"
        onClick={onReplaceSelection}
        testId="codeblock-replace-selection"
      >
        <ArrowPathRoundedSquareIcon className="h-3.5 w-3.5" />
      </IconAction>
      <IconAction
        tooltip="Replace Function or Class at Cursor"
        onClick={onReplaceSymbol}
        testId="codeblock-replace-symbol"
      >
        <CodeBracketSquareIcon className="h-3.5 w-3.5" />
      </IconAction>
      <IconAction
        tooltip="Insert at…"
        onClick={onSmartInsert}
        testId="codeblock-smart-insert"
      >
        <MapPinIcon className="h-3.5 w-3.5" />
      </IconAction>
    </>
  );
}

export function ApplyDiffButton({ onClick }: { onClick: () => void }) {
  return (
    <HoverItem className="!p-0">
      <div
        data-testid="codeblock-apply-diff"
        className="text-lightgray flex cursor-pointer items-center gap-1 text-xs hover:brightness-125"
        onClick={onClick}
      >
        <DocumentCheckIcon className="h-3.5 w-3.5" />
        <span>Apply patch</span>
      </div>
    </HoverItem>
  );
}
