import type { ReactNode } from "react";
import type { DesktopProject } from "../../../project-memory-ui.js";
import { AnchorChip } from "../project-management/AnchorChip.js";
import { stageMagnets } from "./project-stage-model.js";

export function ProjectAnchorChips({
  project,
  onOpen,
  disclosure,
  children
}: {
  project: DesktopProject;
  onOpen?: (anchorId: string, opener: HTMLElement) => void;
  disclosure?: ReactNode;
  children?: ReactNode;
}) {
  const anchors = stageMagnets(project);
  if (!anchors.length && !disclosure && !children) return null;

  return (
    <div
      className="v1-project-anchor-controls"
      aria-label="Project Anchors"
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
        {children}
      </div>
    </div>
  );
}
