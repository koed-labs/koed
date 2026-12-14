import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent
} from "react";
import { Button, Popover } from "@koed-labs/ui";
import "./home-sidebar-tour.css";

export const tourSteps = {
  history: 9,
  historyDetails: 10,
  recall: 11,
  recallRequests: 12,
  finish: 13
} as const;
export type HomeSidebarTourStep =
  | 1
  | 2
  | 3
  | 4
  | 5
  | 6
  | 7
  | 8
  | (typeof tourSteps)[keyof typeof tourSteps];

export type HomeSidebarTourProject = {
  id: string;
  name: string;
  requestId: string;
};

export type HomeSidebarTourState = {
  step: HomeSidebarTourStep;
  project?: HomeSidebarTourProject;
  onStep: (step: HomeSidebarTourStep) => void;
  onDismiss: () => Promise<void>;
  onFinish?: () => Promise<void>;
  waitingForInventory?: boolean;
  saveAndContinue?: {
    onSave: () => void;
    disabled: boolean;
    describedBy?: string;
  };
};

const steps: Record<
  HomeSidebarTourStep,
  {
    title: string;
    text: string;
    nextParagraph?: string;
    back?: HomeSidebarTourStep;
    next?: HomeSidebarTourStep;
  }
> = {
  1: {
    title: "Your conversations",
    text: "Koed makes conversations from your connected AI clients searchable.",
    next: 2
  },
  2: {
    title: "Find your conversations",
    text: "Anchors group conversations by Git repository or folder.",
    nextParagraph: "Find the rest under No anchor.",
    back: 1,
    next: 3
  },
  3: {
    title: "Manage Projects",
    text: "Use Projects to keep related conversations together.",
    back: 2,
    next: 4
  },
  4: {
    title: "Create a Project",
    text: "Koed creates Projects when it finds past conversations. You can create your own Project to group related conversations.",
    nextParagraph: "Select the + button to create a new project",
    back: 3
  },
  5: {
    title: "Name your Project",
    text: "Enter a name. Select Create Project.",
    back: 4
  },
  6: {
    title: "Customize your Project",
    text: "Use General to rename your Project. Use Kin to change its look.",
    nextParagraph: "Select Conversations to continue.",
    back: 5
  },
  7: {
    title: "Add an Anchor",
    text: "An Anchor adds existing and future conversations from a folder or Git repository.",
    back: 6,
    next: 8
  },
  8: {
    title: "Add a conversation to a Project",
    text: "Drag a conversation from Anchors onto a Project. Only that conversation joins the Project. It stays in its original Anchor.",
    back: 7,
    next: tourSteps.history
  },
  [tourSteps.history]: {
    title: "Capture and history",
    text: "Check here to see when Koed saves new conversations or imports earlier ones.",
    nextParagraph: "Open the highlighted panel to continue.",
    back: 8
  },
  [tourSteps.historyDetails]: {
    title: "Check progress by client",
    text: "See which clients are saving conversations or importing history.",
    back: tourSteps.history,
    next: tourSteps.recall
  },
  [tourSteps.recall]: {
    title: "Recall activity",
    text: "Click here to access the recall metrics page.",
    back: tourSteps.historyDetails
  },
  [tourSteps.recallRequests]: {
    title: "Review recall requests",
    text: "Review recall requests from your connected AI clients here.",
    nextParagraph:
      "By default, Koed searches the Projects that contain your current conversation. You can ask it to search a specific Project or search across Projects.",
    back: tourSteps.recall,
    next: tourSteps.finish
  },
  [tourSteps.finish]: {
    title: "Try recall",
    text: "In a connected AI client, try asking “What did I work on recently?” Watch Koed at work. 🚀",
    back: tourSteps.recallRequests
  }
};

export function HomeSidebarTour({
  tour,
  anchor,
  focusFallback = null,
  sidebarVisible = true,
  sidebarWidth,
  inline = false,
  inDialog = false,
  hasConversations = true,
  hasProject = true,
  canCreate = true,
  canAddAnchor = true,
  busy = false
}: {
  tour: HomeSidebarTourState;
  anchor?: HTMLElement;
  focusFallback?: HTMLElement | null;
  sidebarVisible?: boolean;
  sidebarWidth?: number;
  inline?: boolean;
  inDialog?: boolean;
  hasConversations?: boolean;
  hasProject?: boolean;
  canCreate?: boolean;
  canAddAnchor?: boolean;
  busy?: boolean;
}) {
  const {
    step,
    onStep,
    onDismiss,
    onFinish = onDismiss,
    waitingForInventory,
    saveAndContinue
  } = tour;
  const corner = step === 1 || step >= tourSteps.recallRequests;
  const { title, text, nextParagraph, back, next } = steps[step];
  const panelRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const focusStep = useRef(false);
  const saving = useRef(false);
  const [dismissing, setDismissing] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const positionAnchor = useMemo(() => {
    const sidebar = sidebarVisible
      ? anchor?.closest(".v1-navigation-sidebar")
      : null;
    if (!sidebar || !anchor || inline) return anchor;
    // Keep the card clear of both scroll areas and the resize handle.
    return {
      contextElement: anchor,
      getBoundingClientRect: () => {
        const target = anchor.getBoundingClientRect();
        return new DOMRect(
          sidebar.getBoundingClientRect().right,
          target.top,
          0,
          target.height
        );
      }
    };
  }, [anchor, inline, sidebarVisible, sidebarWidth]);

  useEffect(() => {
    if (!focusStep.current || !headingRef.current) return;
    focusStep.current = false;
    headingRef.current.focus({ preventScroll: true });
  }, [step, positionAnchor]);

  const go = (next: HomeSidebarTourStep) => {
    focusStep.current = true;
    onStep(next);
  };
  const dismiss = async (finish = false) => {
    if (saving.current || busy) return;
    saving.current = true;
    setDismissing(true);
    setSaveError(false);
    try {
      await (finish ? onFinish : onDismiss)();
      if (
        !finish &&
        (panelRef.current?.contains(document.activeElement) ||
          document.activeElement === document.body)
      )
        (anchor?.isConnected ? anchor : focusFallback)?.focus({
          preventScroll: true
        });
    } catch {
      setSaveError(true);
      setDismissing(false);
    } finally {
      saving.current = false;
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    void dismiss();
  };

  const card = (
    <>
      <div aria-live="polite">
        <p className="v1-home-tour-progress">
          Step {step} of {tourSteps.finish}
        </p>
        <h2 ref={headingRef} tabIndex={-1}>
          {title}
        </h2>
        <p>{text}</p>
        {nextParagraph && <p>{nextParagraph}</p>}
        {waitingForInventory && <p>Wait for Projects and Anchors to load.</p>}
        {step >= 2 && step <= 8 && !sidebarVisible && (
          <p>Open the sidebar to try this step.</p>
        )}
        {step === 2 && !hasConversations && (
          <p>Anchors appear when Koed captures a conversation.</p>
        )}
        {step === 4 && !canCreate && (
          <p>Wait for Koed to start before you create a Project.</p>
        )}
        {step === 7 && !canAddAnchor && <p>There are no Anchors to add yet.</p>}
        {step === 8 && (!hasProject || !hasConversations) && (
          <p>You need a captured conversation and a Project.</p>
        )}
      </div>
      {saveError && (
        <p role="alert">Koed did not save your choice. Try again.</p>
      )}
      <div className="v1-home-tour-actions">
        {step !== 8 && step !== tourSteps.finish && (
          <Button
            size="xs"
            variant="ghost"
            disabled={dismissing || busy}
            onClick={() => void dismiss()}
          >
            Skip tour
          </Button>
        )}
        <div>
          {back && (
            <Button
              size="xs"
              variant="ghost"
              disabled={dismissing || busy}
              onClick={() => go(back)}
            >
              Back
            </Button>
          )}
          {(next || step === tourSteps.finish) && (
            <Button
              size="xs"
              aria-describedby={saveAndContinue?.describedBy}
              disabled={
                dismissing ||
                busy ||
                waitingForInventory ||
                saveAndContinue?.disabled
              }
              onClick={
                saveAndContinue?.onSave ??
                (() => (next ? go(next) : void dismiss(true)))
              }
            >
              {saveAndContinue ? "Save and continue" : next ? "Next" : "Finish"}
            </Button>
          )}
        </div>
      </div>
    </>
  );
  if (corner || inline || inDialog)
    return (
      <div
        aria-label="Sidebar tour"
        className={
          corner
            ? "v1-home-tour v1-home-tour-corner"
            : inDialog
              ? "v1-app v1-home-tour v1-home-tour-dialog"
              : "v1-home-tour v1-home-tour-inline"
        }
        data-home-tour={step}
        onKeyDown={onKeyDown}
        ref={panelRef}
        role="region"
      >
        {card}
      </div>
    );
  if (!positionAnchor) return null;
  return (
    <Popover.Root
      open
      modal={false}
      onOpenChange={(_, event) => {
        event.cancel();
        event.allowPropagation();
      }}
    >
      <Popover.Portal>
        <Popover.Positioner
          className="v1-home-tour-positioner"
          data-history-details={step === tourSteps.historyDetails || undefined}
          anchor={positionAnchor}
          positionMethod="fixed"
          side={sidebarVisible ? "right" : "bottom"}
          align={sidebarVisible && step !== 3 ? "center" : "start"}
          sideOffset={sidebarVisible ? 20 : 12}
          collisionPadding={12}
          collisionAvoidance={{
            side: "none",
            align: "shift",
            fallbackAxisSide:
              step === tourSteps.historyDetails ? "start" : "none"
          }}
          sticky
        >
          <Popover.Popup
            data-home-tour={step}
            aria-label="Sidebar tour"
            className="v1-app v1-home-tour"
            ref={panelRef}
            initialFocus={
              step === 8 || step === tourSteps.historyDetails
                ? headingRef
                : false
            }
            finalFocus={false}
            onKeyDown={onKeyDown}
          >
            <Popover.Arrow className="v1-home-tour-arrow" />
            {card}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
