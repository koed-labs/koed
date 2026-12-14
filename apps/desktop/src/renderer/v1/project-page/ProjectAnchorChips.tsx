import { useMemo, type ReactNode } from "react";
import { Badge } from "@koed-labs/ui";
import type { DesktopProject } from "../../../project-memory-ui.js";
import { AnchorChip } from "../project-management/AnchorChip.js";
import {
  countDirectConversations,
  stageMagnets
} from "./project-stage-model.js";

export function ProjectAnchorChips({
  project,
  onOpen,
  disclosure
}: {
  project: DesktopProject;
  onOpen?: (anchorId: string | null, opener: HTMLElement) => void;
  disclosure?: ReactNode;
}) {
  const anchors = stageMagnets(project);
  const directCount = useMemo(
    () => countDirectConversations(project),
    [project]
  );
  if (!anchors.length && !directCount && !disclosure) return null;

  return (
    <div
      className="v1-detail-context-row v1-project-anchor-controls"
      aria-label="Anchor controls"
      role="group"
    >
      {disclosure}
      <div className="v1-pm-tags">
        {anchors.map(({ id, kind, label }) => (
          <AnchorChip
            key={id}
            kind={kind}
            label={
              kind === "folder"
                ? (label.split(/[\\/]/).filter(Boolean).at(-1) ?? label)
                : label
            }
            title={label}
            disabled={!onOpen}
            onClick={(event) => onOpen?.(id, event.currentTarget)}
          />
        ))}
        {directCount > 0 && (
          <button
            type="button"
            aria-haspopup="dialog"
            disabled={!onOpen}
            onClick={(event) => onOpen?.(null, event.currentTarget)}
            title={`${directCount} ${directCount === 1 ? "Conversation" : "Conversations"} added directly`}
          >
            <Badge variant="outline">+{directCount} direct</Badge>
          </button>
        )}
      </div>
    </div>
  );
}
