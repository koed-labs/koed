import { useContext, useRef } from "react";
import {
  Button,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuPopup,
  DropdownMenuTrigger
} from "@koed-labs/ui";
import {
  ArrowRight,
  Ellipsis,
  Folder,
  MessageSquareText,
  Pin,
  PinOff,
  Settings2
} from "lucide-react";
import type { SidebarConversation } from "../project-sidebar-model.js";
import { SidebarPinsContext } from "../use-sidebar-pins.js";

export type ConversationAction = "membership" | "move" | "context";

export function ConversationActions({
  row,
  memberships,
  onAction,
  busy,
  preview,
  placement = "sidebar"
}: {
  row: SidebarConversation;
  memberships: ReadonlyMap<string, ReadonlySet<string>>;
  onAction?: (row: SidebarConversation, action: ConversationAction) => void;
  busy?: boolean;
  preview?: (opener: HTMLButtonElement) => void;
  placement?: "sidebar" | "page";
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const { pins, ready, toggle } = useContext(SidebarPinsContext);
  const pinned = pins.some((pin) => row.aliases.includes(pin));
  const projectIds = new Set(
    row.aliases.flatMap((alias) => [...(memberships.get(alias) ?? [])])
  );
  // Moving replaces one named Project membership.
  const moveSource = projectIds.size === 1 ? [...projectIds][0] : undefined;
  const canManage = row.sessionId && !row.managementPending && !busy;
  const page = placement === "page";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            ref={trigger}
            variant="ghost"
            size="icon-xs"
            className={page ? "v1-project-actions-trigger" : "v1-pm-row-menu"}
            aria-label={`Actions for ${row.title}`}
          >
            <Ellipsis aria-hidden="true" />
          </Button>
        }
      />
      <DropdownMenuPopup
        className="v1-app v1-project-ui v1-pm-menu"
        align={page ? "end" : "start"}
      >
        {preview && (
          <DropdownMenuItem
            onClick={() => {
              if (trigger.current) preview(trigger.current);
            }}
          >
            <MessageSquareText />
            Show captured context
          </DropdownMenuItem>
        )}
        {onAction && (
          <>
            <DropdownMenuItem
              disabled={!canManage}
              onClick={() => onAction(row, "membership")}
            >
              <Folder />
              Project memberships
            </DropdownMenuItem>
            {moveSource && (
              <DropdownMenuItem
                disabled={!canManage}
                onClick={() =>
                  onAction({ ...row, sourceProjectId: moveSource }, "move")
                }
              >
                <ArrowRight />
                Move to Project
              </DropdownMenuItem>
            )}
          </>
        )}
        <DropdownMenuItem
          disabled={!ready}
          onClick={() => toggle(row.key, row.aliases)}
        >
          {pinned ? <PinOff /> : <Pin />}
          {pinned ? "Unpin" : "Pin"}
        </DropdownMenuItem>
        {onAction && (
          <DropdownMenuItem
            disabled={!canManage}
            onClick={() => onAction(row, "context")}
          >
            <Settings2 />
            Correct source context
          </DropdownMenuItem>
        )}
      </DropdownMenuPopup>
    </DropdownMenu>
  );
}
