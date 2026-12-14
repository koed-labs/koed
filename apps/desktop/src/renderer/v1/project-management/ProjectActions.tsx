import { useContext, useRef } from "react";
import {
  Button,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuPopup,
  DropdownMenuTrigger
} from "@koed-labs/ui";
import { Ellipsis, Pin, PinOff, Settings2 } from "lucide-react";
import { projectPinKey } from "../project-sidebar-model.js";
import { SidebarPinsContext } from "../use-sidebar-pins.js";

export function ProjectActions({
  project,
  placement = "sidebar",
  settings,
  settingsBusy
}: {
  project: { id: string; name: string };
  placement?: "sidebar" | "page";
  settings?: ((opener: HTMLButtonElement) => void) | undefined;
  settingsBusy?: boolean | undefined;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const { pins, ready, toggle } = useContext(SidebarPinsContext);
  const pinKey = projectPinKey(project.id);
  const pinned = pins.includes(pinKey);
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
            aria-label={`Actions for Project ${project.name}`}
          >
            <Ellipsis aria-hidden="true" />
          </Button>
        }
      />
      <DropdownMenuPopup
        className="v1-app v1-project-ui v1-pm-menu"
        align={page ? "end" : "start"}
      >
        {settings && (
          <DropdownMenuItem
            disabled={settingsBusy}
            onClick={() => {
              if (trigger.current) settings(trigger.current);
            }}
          >
            <Settings2 />
            Project settings
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          disabled={!ready}
          onClick={() => toggle(pinKey, [pinKey])}
        >
          {pinned ? <PinOff /> : <Pin />}
          {pinned ? "Unpin Project" : "Pin Project"}
        </DropdownMenuItem>
      </DropdownMenuPopup>
    </DropdownMenu>
  );
}
