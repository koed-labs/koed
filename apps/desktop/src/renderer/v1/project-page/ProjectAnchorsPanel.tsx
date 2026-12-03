import { useId, useState, type ReactNode } from "react";
import { ChevronUp } from "lucide-react";
import "./project-anchors-panel.css";

export function ProjectAnchorsPanel({
  anchorChips,
  children
}: {
  anchorChips?: ReactNode;
  children: ReactNode;
}) {
  const panelId = useId();
  const titleId = useId();
  const [state, setState] = useState<"unopened" | "open" | "closed">(
    "unopened"
  );
  const open = state === "open";
  return (
    <section className="v1-project-anchors" aria-labelledby={titleId}>
      <header className="v1-project-anchors-header">
        <h2 id={titleId}>
          <button
            type="button"
            className="v1-project-anchors-disclosure"
            aria-expanded={open}
            aria-controls={panelId}
            onClick={() =>
              setState((previous) => (previous === "open" ? "closed" : "open"))
            }
          >
            <ChevronUp aria-hidden="true" />
            Anchors
          </button>
        </h2>
        {anchorChips && (
          <div className="v1-project-anchors-chips">{anchorChips}</div>
        )}
      </header>
      <div id={panelId} hidden={!open} className="v1-project-anchors-body">
        {state !== "unopened" && (
          <div className="v1-project-anchors-map">{children}</div>
        )}
      </div>
    </section>
  );
}
