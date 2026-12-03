import { KoedLogo } from "../KoedLogo.js";
import { useCallback, useEffect, useRef, type ReactNode } from "react";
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
import type { AccountDesktopApi } from "@koed-labs/shared/account";
import {
  DesktopUpdateDot,
  DesktopUpdateNotice
} from "../update/DesktopUpdate.js";
import type { DesktopUpdateController } from "../update/use-desktop-update.js";
import type {
  NavigationRoute,
  SidebarProject
} from "./project-sidebar-model.js";
import { SidebarPinsContext, useSidebarPins } from "./use-sidebar-pins.js";
import "./navigation.css";

type Props = {
  children: ReactNode;
  projects: readonly SidebarProject[];
  route: NavigationRoute;
  scopeKey: string | null;
  // A Project for the sidebar to expand; see ProjectSidebar.
  revealProject?: { projectId: string; key: number } | null;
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
  return (
    <SidebarProvider
      className="v1-app v1-navigation"
      data-mac-title-bar={window.koedDesktop?.macTitleBar || undefined}
      style={{ "--sidebar-width": "280px" } as React.CSSProperties}
    >
      <SidebarPinsContext.Provider value={sidebarPins}>
        <ShellContent {...props} />
      </SidebarPinsContext.Provider>
    </SidebarProvider>
  );
}
function ShellContent(props: Props) {
  const { isMobile, open, openMobile, setOpen, setOpenMobile } = useSidebar();
  const projectsVisible = isMobile ? openMobile : open;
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
  useEffect(() => {
    setOpenMobile(false);
    mainRef.current?.focus({ preventScroll: true });
  }, [routeKey, setOpenMobile]);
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
  const railButton = (
    label: string,
    icon: ReactNode,
    onClick: () => void,
    active = false,
    className = ""
  ) => (
    <SidebarMenuItem>
      <SidebarMenuButton
        className={`v1-nav-rail-button ${className}`}
        aria-label={label}
        title={label}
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
            aria-label="Toggle sidebar"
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
                  "v1-nav-rail-kin"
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
          <SidebarMenu>
            {railButton(
              "Recall activity",
              <ChartNoAxesColumn size={19} strokeWidth={2} />,
              () => props.onSelect({ kind: "recall" }),
              props.route.kind === "recall"
            )}
            {railButton(
              "Settings",
              <>
                <Settings size={19} strokeWidth={2} />
                <DesktopUpdateDot update={props.update} />
              </>,
              props.onSettings
            )}
            <AccountMenu api={props.accountApi} />
          </SidebarMenu>
        </SidebarFooter>
      </Sidebar>
      <Sidebar
        collapsible="offcanvas"
        className="v1-app v1-navigation-sidebar"
        aria-label="Projects and Anchors"
      >
        <ProjectSidebar
          key={props.scopeKey}
          projects={props.projects}
          route={props.route}
          onSelect={(route) => {
            setOpenMobile(false);
            props.onSelect(route);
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
        />
        {props.update ? <DesktopUpdateNotice update={props.update} /> : null}
      </Sidebar>
      {props.kinPanel?.(focusKinFallback, projectsVisible)}
      <SidebarInset className="v1-navigation-main" ref={mainRef} tabIndex={-1}>
        <div className="v1-navigation-content">{props.children}</div>
      </SidebarInset>
    </>
  );
}
