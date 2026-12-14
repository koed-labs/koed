import { useState } from "react";
import { Button, Tooltip, TooltipPopup, TooltipTrigger } from "@koed-labs/ui";
import { Info } from "lucide-react";
import type {
  PersonalDesktopConversationRecall,
  PersonalDesktopProjectRecall
} from "@koed-labs/shared/personal-desktop";
import "./conversation-recall.css";

function messages(count: number, qualifier: string) {
  return `${count.toLocaleString()} ${qualifier}${count === 1 ? "message" : "messages"}`;
}

function conversations(count: number, qualifier = "") {
  return `${count.toLocaleString()} ${qualifier}${count === 1 ? "Conversation" : "Conversations"}`;
}

function timelineStatus(
  recall: PersonalDesktopConversationRecall | null | undefined,
  indexAvailable: boolean | undefined
) {
  if (indexAvailable === false || recall === null)
    return { label: "Recall unavailable" };
  if (!recall) return { label: "Checking Recall…" };
  const {
    captureCount,
    searchableCaptureCount,
    lcmCaptureCount,
    pendingRecall
  } = recall;
  if (!captureCount)
    return { label: "No captured messages to check for Recall" };

  const missing = Math.max(0, captureCount - searchableCaptureCount);
  const pending = Math.min(pendingRecall?.count ?? 0, missing);
  const unknown = missing - pending;
  const position = pendingRecall?.position;
  const preparing = messages(
    pending,
    position && position !== "mixed" ? `${position} ` : ""
  );
  return {
    label: pending
      ? `${preparing} being prepared for Recall`
      : missing
        ? `${messages(missing, "captured ")} unavailable for Recall`
        : "All captured messages available for Recall",
    detail: [
      `${searchableCaptureCount.toLocaleString()} of ${messages(captureCount, "captured ")} available for Recall`,
      lcmCaptureCount > 0 &&
        `${messages(lcmCaptureCount, "")} covered by LCM summaries`,
      pending > 0 && `${preparing} queued or processing`,
      unknown > 0 && `${messages(unknown, "")} with unknown processing status`
    ]
      .filter(Boolean)
      .join("\n")
  };
}

export function ConversationRecallStatus({
  recall,
  indexAvailable,
  variant = "row"
}: {
  recall?: PersonalDesktopConversationRecall | null;
  indexAvailable?: boolean;
  variant?: "row" | "timeline";
}) {
  const usable = indexAvailable !== false && recall;
  const tone = !usable
    ? recall === undefined && indexAvailable !== false
      ? "checking"
      : "unknown"
    : recall.searchableCaptureCount === 0
      ? "none"
      : recall.searchableCaptureCount >= recall.captureCount
        ? "ready"
        : "partial";
  if (variant === "timeline") {
    const status = timelineStatus(recall, indexAvailable);
    return <RecallStatus {...status} tone={tone} />;
  }
  const label =
    indexAvailable === false || recall === null
      ? "Recall unavailable"
      : recall === undefined
        ? "Checking Recall…"
        : tone === "none"
          ? "No captured messages available for Recall"
          : tone === "ready"
            ? "Recallable"
            : "Partly recallable";
  const detail =
    usable && recall.captureCount > 0
      ? `${recall.searchableCaptureCount.toLocaleString()} of ${recall.captureCount.toLocaleString()} captured messages available for Recall in Personal Memory`
      : undefined;
  return <RecallStatus label={label} detail={detail} tone={tone} compact />;
}

export function ProjectRecallStatus({
  recall
}: {
  recall?: PersonalDesktopProjectRecall | null;
}) {
  if (recall === undefined)
    return <RecallStatus label="Checking Recall…" tone="checking" />;
  if (recall === null)
    return (
      <RecallStatus label="Project Recall status unavailable" tone="unknown" />
    );
  const {
    conversationCount,
    recallableCount,
    fullyRecallableCount,
    pendingRecall
  } = recall;
  if (!conversationCount) return null;
  const partlyAvailable = recallableCount - fullyRecallableCount;
  const unavailable = conversationCount - recallableCount;
  const { count, position } = pendingRecall ?? {};
  const age =
    position === "recent" ? "recent " : position === "earlier" ? "older " : "";
  const preparing = count ? conversations(count, age) : undefined;
  const detail = [
    `${fullyRecallableCount.toLocaleString()} of ${conversations(conversationCount)} fully available for Recall`,
    partlyAvailable > 0 && `${conversations(partlyAvailable)} partly available`,
    unavailable > 0 && `${conversations(unavailable)} unavailable for Recall`,
    preparing && `${preparing} with messages queued or processing`
  ]
    .filter(Boolean)
    .join("\n");
  const tone =
    fullyRecallableCount === conversationCount
      ? "ready"
      : recallableCount > 0
        ? "partial"
        : "none";
  const label = preparing
    ? `${preparing} being prepared for Recall`
    : tone === "ready"
      ? "All captured Conversations available for Recall"
      : tone === "partial"
        ? "Some Conversations have limited Recall"
        : "No captured messages available for Recall";
  return <RecallStatus label={label} detail={detail} tone={tone} />;
}

function RecallStatus({
  label,
  detail,
  tone,
  compact = false
}: {
  label: string;
  detail?: string;
  tone: "none" | "partial" | "ready" | "checking" | "unknown";
  compact?: boolean;
}) {
  return (
    <span
      className="v1-conversation-recall-status"
      data-tone={tone}
      data-compact={compact || undefined}
      title={compact ? [label, detail].filter(Boolean).join(". ") : undefined}
    >
      <span className="v1-recall-marker" aria-hidden="true" />
      {compact ? (
        <span className="sr-only">{label}</span>
      ) : (
        <span role="status">{label}</span>
      )}
      {!compact && detail && <RecallDetails detail={detail} />}
    </span>
  );
}

function RecallDetails({ detail }: { detail: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger
        delay={0}
        closeOnClick={false}
        onClick={() => setOpen(true)}
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="v1-recall-info"
            aria-label="Recall coverage details"
          />
        }
      >
        <Info aria-hidden="true" />
      </TooltipTrigger>
      <TooltipPopup
        role="tooltip"
        align="start"
        className="max-w-88 whitespace-pre-line text-left text-pretty"
      >
        {detail}
      </TooltipPopup>
    </Tooltip>
  );
}
