import type {
  ConversationSummaryState,
  FloatingKinActivity,
  FloatingKinPreview,
  FloatingKinPreviewRequest,
  FloatingKinSummary,
  FloatingKinSummaryLatest,
  FloatingKinSummaryOpen,
  FloatingKinSummaryRequest,
  FloatingKinSummaryTarget,
  PageSummaryBatchResult,
  PageSummaryRequest
} from "@koed-labs/shared";

export type FloatingKinActivityState =
  | { state: "stopped" | "starting" | "unavailable" | "signed_out" }
  | ({ state: "running" } & FloatingKinActivity);

export type FloatingKinSize = { width: number; height: number };
export type FloatingKinDrag =
  | { phase: "start" | "move"; x: number; y: number }
  | { phase: "end" };

export type KinPlacement = "sidebar" | "desktop";
export type KinPresentation = {
  placement: KinPlacement;
  revision: number;
  sidebarPending?: boolean;
};

export type KinSummaryTarget = FloatingKinSummaryTarget;
export type KinLatestSummary = FloatingKinSummaryLatest;
export type KinReopenedSummary = FloatingKinSummaryOpen;

export type KinActivityBridge = {
  activity: () => Promise<FloatingKinActivityState>;
  preview: (input: FloatingKinPreviewRequest) => Promise<FloatingKinPreview>;
  summarize: (input: FloatingKinSummaryRequest) => Promise<FloatingKinSummary>;
  latest: (target: KinSummaryTarget) => Promise<KinLatestSummary>;
  reopen: (target: KinSummaryTarget) => Promise<KinReopenedSummary>;
  cancel: () => Promise<void>;
  recentConversationSummary?: PageSummaryBridge;
};

export type KinSurfaceBridge = {
  activity: (revision?: number) => Promise<FloatingKinActivityState>;
  preview: (
    input: FloatingKinPreviewRequest,
    revision?: number
  ) => Promise<FloatingKinPreview>;
  summarize: (
    input: FloatingKinSummaryRequest,
    revision?: number
  ) => Promise<FloatingKinSummary>;
  latest: (
    target: KinSummaryTarget,
    revision?: number
  ) => Promise<KinLatestSummary>;
  reopen: (
    target: KinSummaryTarget,
    revision?: number
  ) => Promise<KinReopenedSummary>;
  cancel: (revision?: number) => Promise<void>;
  recentConversationSummary?: {
    read: (
      id: string,
      revision?: number
    ) => Promise<ConversationSummaryState | null>;
    refresh: (id: string, revision?: number) => Promise<FloatingKinSummary>;
  };
  onPresentation?: (listener: (state: KinPresentation) => void) => () => void;
};

export type PageSummaryBridge = {
  read: (id: string) => Promise<ConversationSummaryState | null>;
  refresh: (id: string) => Promise<FloatingKinSummary>;
};

export type ReadPageSummaryBatch = (
  targets: readonly PageSummaryRequest[]
) => Promise<PageSummaryBatchResult>;

export type DesktopKinBridge = KinSurfaceBridge & {
  readPageSummaryBatch?: ReadPageSummaryBatch;
  conversationSummary?: PageSummaryBridge;
  projectSummary?: PageSummaryBridge;
  setShellVisible: (visible: boolean) => void;
  confirmPresentation: (revision: number) => void;
  onOpenAiModels: (listener: (acknowledge: () => void) => void) => () => void;
  onOpenSummarySettings?: (
    listener: (acknowledge: () => void) => void
  ) => () => void;
  onOpenConversation: (
    listener: (sessionId: string, acknowledge: () => void) => void
  ) => () => void;
  onPresentation: (listener: (state: KinPresentation) => void) => () => void;
};

export type FloatingKinBridge = KinSurfaceBridge & {
  completeExit: (revision: number) => void;
  openDesktop: (revision: number) => void;
  openAiModels: (revision: number) => void;
  openSummarySettings?: (revision: number) => void;
  openConversation: (revision: number, sessionId: string) => void;
  setInteractive: (interactive: boolean) => void;
  setSize: (size: FloatingKinSize) => void;
  drag: (input: FloatingKinDrag) => void;
  onMainWindowFocus: (listener: (focused: boolean) => void) => () => void;
};

export const floatingKinChannels = {
  activity: "koed:floating-kin:activity",
  preview: "koed:floating-kin:preview",
  summarize: "koed:floating-kin:summarize",
  latest: "koed:floating-kin:latest-summary",
  reopen: "koed:floating-kin:reopen-summary",
  readConversationSummary: "koed:conversation-summary:read",
  refreshConversationSummary: "koed:conversation-summary:refresh",
  readRecentConversationSummary: "koed:floating-kin:read-conversation-summary",
  refreshRecentConversationSummary:
    "koed:floating-kin:refresh-conversation-summary",
  readProjectSummary: "koed:project-summary:read",
  readPageSummaryBatch: "koed:page-summaries:read-batch",
  refreshProjectSummary: "koed:project-summary:refresh",
  cancel: "koed:floating-kin:cancel",
  setInteractive: "koed:floating-kin:set-interactive",
  setSize: "koed:floating-kin:set-size",
  drag: "koed:floating-kin:drag",
  mainWindowFocused: "koed:floating-kin:main-window-focused",
  mainWindowFocusChanged: "koed:floating-kin:main-window-focus-changed",
  setShellVisible: "koed:floating-kin:set-shell-visible",
  presentation: "koed:floating-kin:presentation",
  confirmPresentation: "koed:floating-kin:confirm-presentation",
  completeExit: "koed:floating-kin:complete-exit",
  openDesktop: "koed:floating-kin:open-desktop",
  openAiModels: "koed:floating-kin:open-ai-models",
  showAiModels: "koed:floating-kin:show-ai-models",
  openSummarySettings: "koed:floating-kin:open-summary-settings",
  showSummarySettings: "koed:floating-kin:show-summary-settings",
  openConversation: "koed:floating-kin:open-conversation",
  showConversation: "koed:floating-kin:show-conversation",
  acknowledgeNavigation: "koed:floating-kin:acknowledge-navigation",
  presentationChanged: "koed:floating-kin:presentation-changed"
} as const;
