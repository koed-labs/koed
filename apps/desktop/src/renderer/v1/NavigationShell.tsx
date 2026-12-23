import { KoedLogo } from "../KoedLogo.js";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode
} from "react";
import {
  Sidebar,
  SidebarProvider,
  SidebarHeader,
  SidebarFooter,
  SidebarMenu,
  SidebarMenuItem,
  SidebarMenuButton,
  SidebarInset,
  SidebarTrigger,
  useSidebar
} from "@koed-labs/ui";
import {
  ChartNoAxesColumn,
  ChevronLeft,
  ChevronRight,
  Settings
} from "lucide-react";
import {
  ProjectSidebar,
  type SidebarLive,
  type SidebarManagement
} from "./ProjectSidebar.js";
import { AccountMenu } from "./account-menu.js";
import {
  HomeSidebarTour,
  tourSteps,
  type HomeSidebarTourState
} from "./home/HomeSidebarTour.js";
import type { AccountDesktopApi } from "@koed-labs/shared/account";
import {
  DesktopUpdateDot,
  DesktopUpdateNotice,
  DesktopUpdateRail
} from "../update/DesktopUpdate.js";
import type { DesktopUpdateController } from "../update/use-desktop-update.js";
import {
  hasCapturedSidebarConversation,
  type NavigationRoute,
  type SidebarProject,
  type SidebarProjectReveal
} from "./project-sidebar-model.js";
import { SidebarPinsContext, useSidebarPins } from "./use-sidebar-pins.js";
import { SidebarResizeHandle, useSidebarWidth } from "./SidebarResizeHandle.js";
import { SidebarHistory, type SidebarHistoryProps } from "./SidebarHistory.js";
import "./navigation.css";

type Props = {
  children: ReactNode;
  projects: readonly SidebarProject[];
  history?: SidebarHistoryProps;
  homeTour?: HomeSidebarTourState;
  route: NavigationRoute;
  scopeKey: string | null;
  // A Project for the sidebar to expand; see ProjectSidebar.
  revealProject?: SidebarProjectReveal | null;
  onSelect: (route: NavigationRoute) => void;
  onHome: () => void;
  onSettings: () => void;
  onBack: () => void;
  onForward: () => void;
  canGoBack: boolean;
  canGoForward: boolean;
  loading?: boolean;
  servicesStarting?: boolean;
  inventoryReady?: boolean;
  anchorInventoryReady?: boolean;
  error?: string | null;
  onRetry: () => void;
  management?: SidebarManagement;
  update?: DesktopUpdateController;
  accountApi?: AccountDesktopApi;
  // The live Chief of Staff Kin takes the logo's place on the Home button.
  kinAvatar?: ReactNode;
  kinChips?: ReactNode;
  kinLive?: SidebarLive;
  kinPanel?: (focusFallback: () => void, projectsVisible: boolean) => ReactNode;
};
export function NavigationShell(props: Props) {
  const sidebarPins = useSidebarPins(props.scopeKey);
  const sidebarWidth = useSidebarWidth();
  return (
    <SidebarProvider
      className="v1-app v1-navigation"
      data-mac-title-bar={window.koedDesktop?.macTitleBar || undefined}
      style={
        { "--sidebar-width": `${sidebarWidth.width}px` } as React.CSSProperties
      }
    >
      <SidebarPinsContext.Provider value={sidebarPins}>
        <ShellContent {...props} sidebarWidth={sidebarWidth} />
      </SidebarPinsContext.Provider>
    </SidebarProvider>
  );
}
function ShellContent(
  props: Props & { sidebarWidth: ReturnType<typeof useSidebarWidth> }
) {
  const { isMobile, open, openMobile, setOpen, setOpenMobile } = useSidebar();
  const projectsVisible = isMobile ? openMobile : open;
  const [tourAnchor, setTourAnchor] = useState<HTMLElement | null>(null);
  const [tourNavigation, setTourNavigation] =
    useState<HTMLButtonElement | null>(null);
  const [tourRecall, setTourRecall] = useState<HTMLButtonElement | null>(null);
  const tour = props.homeTour;
  const projectStep = tour && tour.step >= 2 && tour.step <= 8;
  const historyTour =
    tour?.step === tourSteps.history || tour?.step === tourSteps.historyDetails
      ? tour
      : undefined;
  const recallStep = tour?.step === tourSteps.recall;
  const tourInMobileSidebar = isMobile && projectsVisible && !recallStep;
  const tourTarget = recallStep
    ? tourRecall
    : projectStep
      ? projectsVisible
        ? tourAnchor
        : tourNavigation
      : null;
  const tourCard = tour && !historyTour && (
    <HomeSidebarTour
      tour={tour}
      anchor={tourTarget ?? undefined}
      focusFallback={
        tourRecall && tour.step >= tourSteps.recall
          ? tourRecall
          : tourNavigation
      }
      sidebarVisible={projectsVisible || recallStep}
      sidebarWidth={props.sidebarWidth.width}
      inline={tourInMobileSidebar}
      hasConversations={hasCapturedSidebarConversation(props.projects)}
      hasProject={props.projects.some(
        (project) => project.managed && project.id === tour.project?.id
      )}
      canCreate={Boolean(props.management)}
    />
  );
  const sidebarId = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const projectsVisibleRef = useRef(projectsVisible);
  projectsVisibleRef.current = projectsVisible;
  const focusKinFallback = useCallback(() => {
    const target = projectsVisibleRef.current
      ? searchRef.current
      : mainRef.current;
    target?.focus({ preventScroll: true });
  }, []);
  const routeKey = JSON.stringify(props.route);
  const previousRouteKey = useRef(routeKey);
  useEffect(() => {
    if (previousRouteKey.current === routeKey) return;
    previousRouteKey.current = routeKey;
    setOpenMobile(false);
    mainRef.current?.focus({ preventScroll: true });
  }, [routeKey, setOpenMobile]);
  useEffect(() => {
    if (!recallStep) return;
    setOpenMobile(false);
    tourRecall?.focus({ preventScroll: true });
  }, [recallStep, setOpenMobile, tourRecall]);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (isMobile) setOpenMobile(true);
        else setOpen(true);
        requestAnimationFrame(() => searchRef.current?.focus());
      }
      if (event.altKey && event.key === "ArrowLeft" && props.canGoBack) {
        event.preventDefault();
        props.onBack();
      }
      if (event.altKey && event.key === "ArrowRight" && props.canGoForward) {
        event.preventDefault();
        props.onForward();
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [
    isMobile,
    setOpen,
    setOpenMobile,
    props.canGoBack,
    props.canGoForward,
    props.onBack,
    props.onForward
  ]);
  const history = props.history && (
    <SidebarHistory
      {...props.history}
      compact={!projectsVisible}
      tour={historyTour}
      sidebarWidth={props.sidebarWidth.width}
      inlineTour={tourInMobileSidebar}
      onOpen={(id, opener) => {
        if (isMobile && openMobile) {
          setOpenMobile(false);
          opener = tourNavigation ?? opener;
        }
        props.history?.onOpen(id, opener);
      }}
    />
  );
  const railButton = (
    label: string,
    icon: ReactNode,
    onClick: () => void,
    active = false,
    {
      className = "",
      recallTarget = false
    }: { className?: string; recallTarget?: boolean } = {}
  ) => (
    <SidebarMenuItem>
      <SidebarMenuButton
        className={`v1-nav-rail-button ${className}`}
        aria-label={label}
        title={label}
        ref={recallTarget ? setTourRecall : undefined}
        data-home-tour-target={recallTarget ? "recall" : undefined}
        data-home-tour-highlight={recallTarget && recallStep ? true : undefined}
        isActive={active}
        onClick={onClick}
      >
        {icon}
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
  return (
    <>
      <header className="v1-navigation-bar" aria-label="Window navigation">
        <div
          className="v1-navigation-controls"
          data-sidebar-docked={(!isMobile && open) || undefined}
        >
          <SidebarTrigger
            aria-label={isMobile ? "Open navigation" : "Toggle sidebar"}
            ref={setTourNavigation}
            data-home-tour-target="navigation"
            data-home-tour-highlight={
              projectStep && tour.step !== 3 && !projectsVisible
                ? true
                : undefined
            }
            aria-expanded={projectsVisible}
            aria-keyshortcuts="Meta+B Control+B"
            title="Toggle sidebar"
          />
          <div className="v1-navigation-history">
            <button
              type="button"
              aria-label="Go back"
              title="Go back"
              disabled={!props.canGoBack}
              onClick={props.onBack}
            >
              <ChevronLeft />
            </button>
            <button
              type="button"
              aria-label="Go forward"
              title="Go forward"
              disabled={!props.canGoForward}
              onClick={props.onForward}
            >
              <ChevronRight />
            </button>
          </div>
        </div>
      </header>
      <Sidebar
        collapsible="none"
        className="v1-nav-rail"
        aria-label="Koed navigation"
      >
        <SidebarHeader>
          <SidebarMenu>
            {props.kinAvatar
              ? railButton(
                  "Koed, home",
                  props.kinAvatar,
                  props.onHome,
                  props.route.kind === "home",
                  { className: "v1-nav-rail-kin" }
                )
              : railButton(
                  "Koed, home",
                  <KoedLogo color className="v1-logo" />,
                  props.onHome,
                  props.route.kind === "home"
                )}
          </SidebarMenu>
        </SidebarHeader>
        {props.kinChips && (
          <div className="fk-rail-activity">{props.kinChips}</div>
        )}
        <SidebarFooter>
          {!projectsVisible && history}
          <SidebarMenu>
            <DesktopUpdateRail update={props.update} />
            {railButton(
              "Recall activity",
              <ChartNoAxesColumn size={19} strokeWidth={2} />,
              () => props.onSelect({ kind: "recall" }),
              props.route.kind === "recall",
              { recallTarget: true }
            )}
            {railButton(
              "Settings",
              <>
                <Settings size={19} strokeWidth={2} />
                {!props.update?.state?.release?.inApp && (
                  <DesktopUpdateDot update={props.update} />
                )}
              </>,
              props.onSettings
            )}
            <AccountMenu api={props.accountApi} compact={!projectsVisible} />
          </SidebarMenu>
        </SidebarFooter>
      </Sidebar>
      <Sidebar
        collapsible="offcanvas"
        className="v1-app v1-navigation-sidebar"
        aria-label="Projects and Anchors"
        id={sidebarId}
      >
        <ProjectSidebar
          key={props.scopeKey}
          projects={props.projects}
          route={props.route}
          onSelect={(route) => {
            setOpenMobile(false);
            if (route.kind === "home") props.onHome();
            else props.onSelect(route);
          }}
          searchRef={searchRef}
          loading={props.loading}
          servicesStarting={props.servicesStarting}
          inventoryReady={props.inventoryReady}
          anchorInventoryReady={props.anchorInventoryReady}
          error={props.error}
          onRetry={props.onRetry}
          reveal={props.revealProject ?? null}
          management={props.management}
          live={props.kinLive}
          tourStep={projectsVisible && projectStep ? tour.step : undefined}
          tourProjectId={tour?.project?.id}
          onTourAnchor={setTourAnchor}
        />
        {projectsVisible && history}
        {tourInMobileSidebar && tourCard}
        {props.update ? <DesktopUpdateNotice update={props.update} /> : null}
      </Sidebar>
      {!isMobile && open && (
        <SidebarResizeHandle sidebarId={sidebarId} {...props.sidebarWidth} />
      )}
      {props.kinPanel?.(focusKinFallback, projectsVisible)}
      <SidebarInset className="v1-navigation-main" ref={mainRef} tabIndex={-1}>
        {!tourInMobileSidebar && tourCard}
        <div className="v1-navigation-content">{props.children}</div>
      </SidebarInset>
    </>
  );
}
