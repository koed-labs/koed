import { cloneElement, useId, type ReactElement, type ReactNode } from "react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@koed-labs/ui";

const HINT_DELAY_MS = 600;

export function ClientHint({
  reasons,
  trigger,
  children
}: {
  reasons: readonly string[];
  trigger: ReactElement<{ children?: ReactNode }>;
  children: ReactNode;
}) {
  const descriptionId = useId();
  if (!reasons.length) return cloneElement(trigger, undefined, children);
  return (
    <Tooltip>
      <TooltipTrigger
        delay={HINT_DELAY_MS}
        render={trigger}
        aria-describedby={descriptionId}
      >
        {children}
      </TooltipTrigger>
      {/* The popup mounts only while open; this keeps the reason announced. */}
      <span id={descriptionId} hidden>
        {reasons.join(" ")}
      </span>
      <TooltipPopup className="max-w-72">
        <span className="grid gap-1">
          {reasons.map((reason) => (
            <span key={reason}>{reason}</span>
          ))}
        </span>
      </TooltipPopup>
    </Tooltip>
  );
}
