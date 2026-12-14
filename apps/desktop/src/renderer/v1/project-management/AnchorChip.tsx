import type { MouseEventHandler } from "react";
import { Badge } from "@koed-labs/ui";
import { Folder, GitFork } from "lucide-react";
import "./project-management.css";

export function AnchorChip({
  kind,
  label,
  title,
  disabled,
  onClick
}: {
  kind: "git" | "folder";
  label: string;
  title?: string;
  disabled?: boolean;
  onClick: MouseEventHandler<HTMLButtonElement>;
}) {
  const Icon = kind === "git" ? GitFork : Folder;
  const name = kind === "git" ? "Git Anchor" : "Folder";
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      onClick={onClick}
      disabled={disabled}
      title={title}
    >
      <Badge variant="outline">
        <Icon aria-hidden="true" />
        <span>{name}</span>
        {label}
      </Badge>
    </button>
  );
}
