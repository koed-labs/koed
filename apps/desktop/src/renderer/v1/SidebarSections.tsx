import {
  useRef,
  useState,
  type ComponentProps,
  type PointerEvent,
  type ReactElement
} from "react";
import { SidebarContent } from "@koed-labs/ui";

const splitKey = "koed:sidebar-projects-percent";
const defaultSplit = 50;
const minimum = 15;
const maximum = 100 - minimum;
const headingHeight = 32;
const collapsedAnchorsHeight = headingHeight + 10;

function clamp(percent: number) {
  return Math.min(maximum, Math.max(minimum, percent));
}

function readSplit() {
  try {
    const saved = window.localStorage.getItem(splitKey);
    const percent = Number(saved);
    if (percent >= minimum && percent <= maximum) return percent;
  } catch {
    // The sidebar also works without persistent storage.
  }
  return defaultSplit;
}

// Keep drag previews local so resizing doesn't re-render every Conversation.
export function SidebarSections({
  projectsOpen,
  anchorsOpen,
  onProjectsOpenChange,
  onAnchorsOpenChange,
  children: [projects, anchors],
  ...props
}: Omit<ComponentProps<typeof SidebarContent>, "children"> & {
  projectsOpen: boolean;
  anchorsOpen: boolean;
  onProjectsOpenChange: (open: boolean) => void;
  onAnchorsOpenChange: (open: boolean) => void;
  children: [ReactElement<{ id: string }>, ReactElement];
}) {
  const [preferred, setPreferred] = useState(readSplit);
  const [preview, setPreview] = useState<number | null>(null);
  const drag = useRef<{
    id: number;
    y: number;
    height: number;
    collapsed: "projects" | "anchors" | null;
  } | null>(null);
  const split = preview ?? preferred;
  const value = !projectsOpen ? 0 : !anchorsOpen ? 100 : split;
  const collapsed = !projectsOpen
    ? "projects"
    : !anchorsOpen
      ? "anchors"
      : null;
  const open = { projects: projectsOpen, anchors: anchorsOpen };
  const setOpen = {
    projects: onProjectsOpenChange,
    anchors: onAnchorsOpenChange
  };
  const projectsRow = projectsOpen
    ? `minmax(${headingHeight}px, ${split}fr)`
    : `${headingHeight}px`;
  const anchorsRow = anchorsOpen
    ? `minmax(${headingHeight}px, ${100 - split}fr)`
    : `${collapsedAnchorsHeight}px`;

  function save(percent: number) {
    if (collapsed) setOpen[collapsed](true);
    setPreferred(percent);
    try {
      window.localStorage.setItem(splitKey, String(percent));
    } catch {
      // Retain the preference for this session.
    }
  }

  function position(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (start?.id !== event.pointerId) return null;
    const delta = event.clientY - start.y;
    // Measure from the collapsed heading and ignore small movements during clicks.
    if (start.collapsed) {
      const fromTop = start.collapsed === "projects";
      if ((fromTop ? delta : -delta) < 3) return null;
      const top = fromTop
        ? headingHeight
        : start.height - collapsedAnchorsHeight;
      return clamp(((top + delta) / start.height) * 100);
    }
    return clamp(preferred + (delta / start.height) * 100);
  }

  function endDrag(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (event.pointerId !== start?.id) return;
    const next = event.type === "pointerup" ? position(event) : null;
    if (next !== null) {
      if (start.collapsed || next !== preferred) save(next);
    } else if (start.collapsed) {
      setOpen[start.collapsed](false);
    }
    drag.current = null;
    setPreview(null);
  }

  return (
    <SidebarContent
      {...props}
      className="v1-nav-scroll"
      style={{
        gridTemplateRows: `${projectsRow} 21px ${anchorsRow}`
      }}
    >
      {projects}
      {projectsOpen || anchorsOpen ? (
        <div
          className="v1-nav-divider"
          role="separator"
          tabIndex={0}
          aria-label="Resize Projects and Anchors"
          aria-controls={projects.props.id}
          aria-orientation="horizontal"
          aria-valuemin={projectsOpen ? minimum : 0}
          aria-valuemax={anchorsOpen ? maximum : 100}
          aria-valuenow={Math.round(value)}
          aria-valuetext={
            !projectsOpen
              ? "Projects collapsed"
              : !anchorsOpen
                ? "Anchors collapsed"
                : `Projects ${Math.round(split)}%, Anchors ${100 - Math.round(split)}%`
          }
          title="Drag to resize. Double-click to reset to 50/50."
          data-resizing={preview !== null || undefined}
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0 || drag.current) return;
            const handle = event.currentTarget;
            const height =
              handle.parentElement!.clientHeight - handle.offsetHeight;
            if (height <= 0) return;
            event.preventDefault();
            handle.focus({ preventScroll: true });
            handle.setPointerCapture(event.pointerId);
            drag.current = {
              id: event.pointerId,
              y: event.clientY,
              height,
              collapsed
            };
            setPreview(preferred);
          }}
          onPointerMove={(event) => {
            if (drag.current?.id !== event.pointerId) return;
            const next = position(event);
            const section = drag.current.collapsed;
            if (section && open[section] !== (next !== null))
              setOpen[section](next !== null);
            if (next !== null) setPreview(next);
          }}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag}
          onDoubleClick={() => save(defaultSplit)}
          onKeyDown={(event) => {
            if (drag.current || event.altKey || event.ctrlKey || event.metaKey)
              return;
            const next = {
              ArrowUp: projectsOpen ? value - 5 : undefined,
              ArrowDown: anchorsOpen ? value + 5 : undefined,
              Home: projectsOpen ? minimum : undefined,
              End: anchorsOpen ? maximum : undefined,
              Enter: defaultSplit
            }[event.key];
            if (next === undefined) return;
            event.preventDefault();
            save(clamp(next));
          }}
        />
      ) : (
        <div className="v1-nav-divider" aria-hidden="true" />
      )}
      {anchors}
    </SidebarContent>
  );
}
