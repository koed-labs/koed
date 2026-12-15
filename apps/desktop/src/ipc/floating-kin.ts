import { z } from "zod";
import { personalProjectKinSchema } from "@koed-labs/shared/personal-desktop";
import type { IpcMain, IpcMainInvokeEvent, WebContents } from "electron";
import { LocalApiRateLimitError } from "../local-api-errors.js";
import {
  conversationSummaryRequestSchema,
  floatingKinPreviewRequestSchema,
  floatingKinSummaryRequestSchema,
  floatingKinSummaryTargetSchema,
  pageSummaryBatchRequestSchema,
  projectPageSummaryRequestSchema,
  type ConversationSummaryState,
  type FloatingKinPreview,
  type FloatingKinPreviewRequest,
  type FloatingKinSummary,
  type FloatingKinSummaryRequest,
  type PageSummaryBatchResult,
  type PageSummaryRequest
} from "@koed-labs/shared";
import {
  floatingKinChannels as channels,
  type FloatingRecall,
  type RecallProject,
  type FloatingKinActivityState,
  type FloatingKinDrag,
  type FloatingKinSize,
  type KinLatestSummary,
  type KinPresentation,
  type KinReopenedSummary,
  type KinSummaryTarget
} from "./floating-kin-protocol.js";

type ReadPageSummary = (
  id: string,
  signal: AbortSignal
) => Promise<ConversationSummaryState | null>;
type RefreshPageSummary = (
  id: string,
  signal: AbortSignal
) => Promise<FloatingKinSummary>;

type FloatingKinRuntime = {
  activity: (signal: AbortSignal) => Promise<FloatingKinActivityState>;
  preview: (
    input: FloatingKinPreviewRequest,
    signal: AbortSignal
  ) => Promise<FloatingKinPreview>;
  summarize: (
    input: FloatingKinSummaryRequest,
    signal: AbortSignal
  ) => Promise<FloatingKinSummary>;
  latest: (
    target: KinSummaryTarget,
    signal: AbortSignal
  ) => Promise<KinLatestSummary>;
  reopen: (
    target: KinSummaryTarget,
    signal: AbortSignal
  ) => Promise<KinReopenedSummary>;
  readPageSummaryBatch?: (
    targets: readonly PageSummaryRequest[],
    signal: AbortSignal
  ) => Promise<PageSummaryBatchResult>;
  readConversationSummary?: ReadPageSummary;
  refreshConversationSummary?: RefreshPageSummary;
  readProjectSummary?: ReadPageSummary;
  refreshProjectSummary?: RefreshPageSummary;
};

// A captured session id; anything longer is not one.
const maxSessionIdLength = 512;

const sizeFrom = (value: unknown): FloatingKinSize | null => {
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).some((key) => key !== "width" && key !== "height") ||
    !("width" in value) ||
    typeof value.width !== "number" ||
    !("height" in value) ||
    typeof value.height !== "number" ||
    !Number.isSafeInteger(value.width) ||
    !Number.isSafeInteger(value.height) ||
    value.width <= 0 ||
    value.height <= 0
  )
    return null;
  return { width: value.width, height: value.height };
};

const dragFrom = (value: unknown): FloatingKinDrag | null => {
  if (!value || typeof value !== "object" || !("phase" in value)) return null;
  if (value.phase === "end" && Object.keys(value).length === 1)
    return { phase: "end" };
  if (
    (value.phase !== "start" && value.phase !== "move") ||
    Object.keys(value).length !== 3 ||
    !("x" in value) ||
    !("y" in value) ||
    typeof value.x !== "number" ||
    typeof value.y !== "number" ||
    !Number.isFinite(value.x) ||
    !Number.isFinite(value.y) ||
    Math.abs(value.x) > 32768 ||
    Math.abs(value.y) > 32768
  )
    return null;
  return { phase: value.phase, x: value.x, y: value.y };
};

const summaryRequests = (runtime: FloatingKinRuntime) => {
  let pending: AbortController | null = null;
  const run = <T>(read: (signal: AbortSignal) => Promise<T>, fallback: T) => {
    const request = new AbortController();
    pending = request;
    return read(request.signal)
      .then((result) => (request.signal.aborted ? fallback : result))
      .finally(() => {
        if (pending === request) pending = null;
      });
  };
  return {
    cancel: () => pending?.abort(),
    run(value: unknown): FloatingKinSummary | Promise<FloatingKinSummary> {
      const input = floatingKinSummaryRequestSchema.safeParse(value);
      if (!input.success) return { status: "unavailable" };
      if (pending) return { status: "busy" };
      return run<FloatingKinSummary>(
        (signal) => runtime.summarize(input.data, signal),
        { status: "cancelled" }
      );
    },
    reopen(value: unknown) {
      const input = floatingKinSummaryTargetSchema.safeParse(value);
      if (!input.success || pending) return null;
      return run<KinReopenedSummary>(
        (signal) => runtime.reopen(input.data, signal),
        null
      );
    },
    refreshConversation(sessionId: string, visible: () => boolean) {
      const refresh = runtime.refreshConversationSummary;
      if (!visible() || !refresh) return { status: "unavailable" as const };
      if (pending) return { status: "busy" as const };
      return run<FloatingKinSummary>(
        async (signal) => {
          const preview = await runtime.preview({ sessionId }, signal);
          if (!preview || signal.aborted || !visible())
            return { status: "unavailable" };
          const result = await refresh(sessionId, signal);
          return visible() ? result : { status: "cancelled" };
        },
        { status: "cancelled" }
      );
    }
  };
};

const activityRequests = (runtime: FloatingKinRuntime) => {
  let pending: {
    controller: AbortController;
    result: Promise<FloatingKinActivityState>;
  } | null = null;
  return {
    cancel() {
      pending?.controller.abort();
      pending = null;
    },
    run() {
      if (pending) return pending.result;
      const controller = new AbortController();
      const result = runtime
        .activity(controller.signal)
        .then<FloatingKinActivityState>((value) =>
          controller.signal.aborted ? { state: "unavailable" } : value
        )
        .finally(() => {
          if (pending?.controller === controller) pending = null;
        });
      pending = { controller, result };
      return result;
    }
  };
};

function previewRequests(runtime: FloatingKinRuntime) {
  let pending: AbortController | undefined;
  return {
    cancel: () => pending?.abort(),
    async run(value: unknown) {
      const input = floatingKinPreviewRequestSchema.safeParse(value);
      if (!input.success) return null;
      pending?.abort();
      const request = new AbortController();
      pending = request;
      try {
        const result = await runtime.preview(input.data, request.signal);
        return request.signal.aborted ? null : result;
      } finally {
        if (pending === request) pending = undefined;
      }
    }
  };
}

export const registerFloatingKinIpc = ({
  ipcMain,
  getWebContents,
  url,
  runtime,
  readRecall,
  mainWindowFocused,
  overlayVisible,
  presentation,
  completeExit,
  openDesktop,
  openRecall,
  openAiModels,
  openSummarySettings,
  openConversation,
  interactive,
  resize,
  drag,
  desktop
}: {
  ipcMain: Pick<IpcMain, "handle" | "on">;
  getWebContents: () => WebContents | null;
  url: string;
  runtime: FloatingKinRuntime;
  readRecall?: () => Promise<{ scope: string; data: FloatingRecall }>;
  mainWindowFocused: () => boolean;
  overlayVisible: () => boolean;
  presentation: () => KinPresentation;
  completeExit: (revision: number) => void;
  openDesktop: () => void;
  openRecall?: (taskId: string, scope: string) => void;
  openAiModels: () => void;
  openSummarySettings?: () => void;
  openConversation: (sessionId: string) => void;
  interactive: (value: boolean) => void;
  resize: (size: FloatingKinSize) => void;
  drag: (input: FloatingKinDrag) => void;
  desktop?: {
    getWebContents: () => WebContents | null;
    url: string;
    isWindowHidden: () => boolean;
    isShellVisible: () => boolean;
    setShellVisible: (visible: boolean) => void;
    acknowledgeNavigation: (id: number) => void;
    confirmPresentation: (revision: number) => void;
  };
}): ((surface?: "overlay" | "desktop" | "kin" | "all") => void) => {
  const trusted = (event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">) =>
    event.sender === getWebContents() &&
    event.senderFrame === event.sender.mainFrame &&
    event.senderFrame?.url === url;
  const assertTrusted = (event: IpcMainInvokeEvent) => {
    if (!trusted(event)) throw new Error("Untrusted Floating Kin IPC sender.");
  };

  const desktopTrusted = (
    event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">
  ) =>
    !!desktop &&
    event.sender === desktop.getWebContents() &&
    event.senderFrame === event.sender.mainFrame &&
    event.senderFrame?.url === desktop.url;
  const createRequests = () => ({
    activity: activityRequests(runtime),
    summaries: summaryRequests(runtime),
    preview: previewRequests(runtime)
  });
  const overlayRequests = createRequests();
  const desktopRequests = createRequests();
  const pageSummaryRefreshes = new Set<AbortController>();
  const cancelPageSummaryRefreshes = () => {
    for (const controller of pageSummaryRefreshes) controller.abort();
    pageSummaryRefreshes.clear();
  };
  const registerPageSummary = (
    readChannel: string,
    refreshChannel: string,
    validateId: (value: unknown) => string | null,
    read: ReadPageSummary | undefined,
    refresh: RefreshPageSummary | undefined
  ) => {
    const authorizedId = (event: IpcMainInvokeEvent, value: unknown) => {
      if (!desktopTrusted(event))
        throw new Error("Untrusted page summary IPC sender.");
      return desktop?.isShellVisible() ? validateId(value) : null;
    };
    ipcMain.handle(readChannel, (event, value: unknown) => {
      const id = authorizedId(event, value);
      return id ? (read?.(id, AbortSignal.timeout(6000)) ?? null) : null;
    });
    ipcMain.handle(
      refreshChannel,
      (
        event,
        value: unknown
      ): FloatingKinSummary | Promise<FloatingKinSummary> => {
        const id = authorizedId(event, value);
        if (!id || !refresh) return { status: "unavailable" };
        const controller = new AbortController();
        pageSummaryRefreshes.add(controller);
        return refresh(id, controller.signal)
          .then<FloatingKinSummary>((result) =>
            controller.signal.aborted ? { status: "cancelled" } : result
          )
          .finally(() => pageSummaryRefreshes.delete(controller));
      }
    );
  };
  registerPageSummary(
    channels.readConversationSummary,
    channels.refreshConversationSummary,
    (sessionId) =>
      conversationSummaryRequestSchema.safeParse({ sessionId }).data
        ?.sessionId ?? null,
    runtime.readConversationSummary,
    runtime.refreshConversationSummary
  );
  registerPageSummary(
    channels.readProjectSummary,
    channels.refreshProjectSummary,
    (projectId) =>
      projectPageSummaryRequestSchema.safeParse({ projectId }).data
        ?.projectId ?? null,
    runtime.readProjectSummary,
    runtime.refreshProjectSummary
  );
  ipcMain.handle(
    channels.readPageSummaryBatch,
    (
      event,
      targets: unknown
    ): PageSummaryBatchResult | Promise<PageSummaryBatchResult> => {
      if (!desktopTrusted(event))
        throw new Error("Untrusted page summary IPC sender.");
      const parsed = pageSummaryBatchRequestSchema.safeParse({ targets });
      if (
        !desktop?.isShellVisible() ||
        !parsed.success ||
        !runtime.readPageSummaryBatch
      )
        return { status: "unavailable" };
      return runtime
        .readPageSummaryBatch(parsed.data.targets, AbortSignal.timeout(6_000))
        .then((result) =>
          desktop.isShellVisible() ? result : { status: "unavailable" }
        );
    }
  );
  const requestsFor = (event: IpcMainInvokeEvent, revision: unknown) => {
    const inApp = desktopTrusted(event);
    if (!inApp) assertTrusted(event);
    const state = presentation();
    if (
      state.revision !== revision ||
      inApp === (state.placement === "desktop")
    )
      return null;
    return inApp ? desktopRequests : overlayRequests;
  };
  const visibleOn = (requests: typeof desktopRequests, revision: unknown) => {
    const state = presentation();
    if (state.revision !== revision) return false;
    return requests === desktopRequests
      ? state.placement === "sidebar" &&
          !state.sidebarPending &&
          Boolean(desktop?.isShellVisible())
      : state.placement === "desktop" && overlayVisible();
  };
  // The isolated widget cannot read the editor's local item preferences.
  // Desktop supplies these looks. The authenticated feed supplies its own scope.
  const catalogSchema = z
    .object({
      scope: z.string().regex(/^[0-9a-f]{64}$/u),
      projects: z.array(
        z
          .object({
            id: z.string().min(1),
            kin: personalProjectKinSchema.optional(),
            kinItems: z.array(z.string().max(128)).optional()
          })
          .strict()
      )
    })
    .strict();
  let catalog:
    | {
        sender: WebContents;
        scope: string;
        projects: Map<string, RecallProject>;
      }
    | undefined;
  let recallSequence = 0;
  const recallVisible = (revision: unknown) =>
    visibleOn(overlayRequests, revision) && desktop?.isWindowHidden();
  let recallTargets:
    | { scope: string; revision: unknown; ids: Set<string> }
    | undefined;
  ipcMain.on(channels.setRecallCatalog, (event, value: unknown) => {
    if (!desktopTrusted(event)) return;
    const parsed = catalogSchema.safeParse(value);
    catalog = parsed.success
      ? {
          sender: event.sender,
          scope: parsed.data.scope,
          projects: new Map(
            parsed.data.projects.map((project) => [project.id, project])
          )
        }
      : undefined;
  });
  ipcMain.handle(channels.liveRecall, (event, revision: unknown) => {
    assertTrusted(event);
    if (!readRecall || !recallVisible(revision)) return null;
    const sequence = ++recallSequence;
    const allowed = () =>
      trusted(event) && sequence === recallSequence && recallVisible(revision);
    return readRecall()
      .then(({ scope, data: snapshot }) => {
        if (!allowed()) return null;
        recallTargets = {
          scope,
          revision,
          ids: new Set(snapshot.tasks.map(({ id }) => id))
        };
        const contents = desktop?.getWebContents();
        const looks =
          catalog?.scope === scope && (!contents || contents === catalog.sender)
            ? catalog.projects
            : undefined;
        return {
          ownerUserId: snapshot.ownerUserId,
          tasks: snapshot.tasks.map(({ id, projectIds, outcome }) => {
            // One widget can represent one Project. Keep the first accepted target
            // stable throughout a multi-Project search.
            const first = projectIds?.[0];
            return first
              ? {
                  id,
                  projectIds: [first],
                  outcome,
                  widgetProject: looks?.get(first) ?? { id: first }
                }
              : { id, projectIds: null, outcome };
          })
        };
      })
      .catch((cause: unknown) => {
        if (!allowed()) return null;
        recallTargets = undefined;
        if (cause instanceof LocalApiRateLimitError)
          return { retryAfterMs: cause.retryAfterSeconds * 1000 };
        throw new Error("Live recall unavailable");
      });
  });
  ipcMain.handle(channels.mainWindowFocused, (event) => {
    assertTrusted(event);
    return mainWindowFocused();
  });
  // Desktop keeps its rail chips while the Kin floats, so it may read
  // activity at either placement. The overlay reads only while it owns the Kin.
  const activityRequestsFor = (event: IpcMainInvokeEvent, revision: unknown) =>
    desktopTrusted(event)
      ? presentation().revision === revision
        ? desktopRequests
        : null
      : requestsFor(event, revision);
  ipcMain.handle(
    channels.activity,
    (event, revision: unknown) =>
      activityRequestsFor(event, revision)?.activity.run() ?? {
        state: "unavailable"
      }
  );
  ipcMain.handle(
    channels.preview,
    (event, value: unknown, revision: unknown) => {
      const requests = requestsFor(event, revision);
      if (!requests) return null;
      const visible = () => visibleOn(requests, revision);
      if (!visible()) return null;
      return requests.preview
        .run(value)
        .then((result) => (visible() ? result : null));
    }
  );
  ipcMain.handle(
    channels.readRecentConversationSummary,
    (event, id: unknown, revision: unknown) => {
      const requests = requestsFor(event, revision);
      const read = runtime.readConversationSummary;
      const input = conversationSummaryRequestSchema.safeParse({
        sessionId: id
      });
      if (
        !requests ||
        !input.success ||
        !read ||
        !visibleOn(requests, revision)
      )
        return null;
      const signal = AbortSignal.timeout(6000);
      // The same recent-capture check used by the preview limits the popup's access.
      const visible = () => !signal.aborted && visibleOn(requests, revision);
      return runtime.preview(input.data, signal).then(async (preview) => {
        if (!preview || !visible()) return null;
        const result = await read(input.data.sessionId, signal);
        return visible() ? result : null;
      });
    }
  );
  ipcMain.handle(
    channels.refreshRecentConversationSummary,
    (event, id: unknown, revision: unknown) => {
      const requests = requestsFor(event, revision);
      const input = conversationSummaryRequestSchema.safeParse({
        sessionId: id
      });
      return requests && input.success
        ? requests.summaries.refreshConversation(input.data.sessionId, () =>
            visibleOn(requests, revision)
          )
        : { status: "unavailable" };
    }
  );
  ipcMain.handle(
    channels.summarize,
    (event, value: unknown, revision: unknown) =>
      requestsFor(event, revision)?.summaries.run(value) ?? {
        status: "unavailable"
      }
  );
  ipcMain.handle(
    channels.latest,
    (event, value: unknown, revision: unknown) => {
      const requests = requestsFor(event, revision);
      const target = floatingKinSummaryTargetSchema.safeParse(value);
      return requests && target.success
        ? runtime.latest(target.data, AbortSignal.timeout(6000))
        : { action: null };
    }
  );
  ipcMain.handle(
    channels.reopen,
    (event, value: unknown, revision: unknown) =>
      requestsFor(event, revision)?.summaries.reopen(value) ?? null
  );
  ipcMain.handle(channels.cancel, (event, revision: unknown) =>
    requestsFor(event, revision)?.summaries.cancel()
  );
  ipcMain.handle(channels.presentation, (event) => {
    if (!desktopTrusted(event)) assertTrusted(event);
    return presentation();
  });
  ipcMain.on(channels.setShellVisible, (event, value: unknown) => {
    if (desktopTrusted(event) && typeof value === "boolean") {
      if (!value) {
        desktopRequests.preview.cancel();
        desktopRequests.summaries.cancel();
        cancelPageSummaryRefreshes();
      }
      desktop?.setShellVisible(value);
    }
  });
  ipcMain.on(channels.acknowledgeNavigation, (event, id: unknown) => {
    if (
      desktopTrusted(event) &&
      typeof id === "number" &&
      Number.isSafeInteger(id)
    )
      desktop?.acknowledgeNavigation(id);
  });
  ipcMain.on(channels.confirmPresentation, (event, value: unknown) => {
    if (desktopTrusted(event) && value === presentation().revision)
      desktop?.confirmPresentation(value);
  });
  ipcMain.on(channels.completeExit, (event, value: unknown) => {
    if (!trusted(event)) return;
    const { placement, sidebarPending, revision } = presentation();
    if (placement === "sidebar" && sidebarPending && value === revision)
      completeExit(revision);
  });
  ipcMain.on(channels.openDesktop, (event, value: unknown) => {
    if (!trusted(event)) return;
    const { placement, revision } = presentation();
    if (placement === "desktop" && value === revision) openDesktop();
  });
  ipcMain.on(
    channels.openRecall,
    (event, revision: unknown, taskId: unknown) => {
      if (
        trusted(event) &&
        recallVisible(revision) &&
        recallTargets?.revision === revision &&
        typeof taskId === "string" &&
        recallTargets?.ids.has(taskId)
      ) {
        openRecall?.(taskId, recallTargets.scope);
      }
    }
  );
  ipcMain.on(channels.openAiModels, (event, value: unknown) => {
    if (!trusted(event)) return;
    const { placement, revision } = presentation();
    if (placement === "desktop" && value === revision) openAiModels();
  });
  ipcMain.on(channels.openSummarySettings, (event, value: unknown) => {
    if (!trusted(event)) return;
    const { placement, revision } = presentation();
    if (placement === "desktop" && value === revision && overlayVisible())
      openSummarySettings?.();
  });
  ipcMain.on(
    channels.openConversation,
    (event, value: unknown, sessionId: unknown) => {
      if (!trusted(event)) return;
      const { placement, revision } = presentation();
      if (
        placement === "desktop" &&
        value === revision &&
        typeof sessionId === "string" &&
        sessionId.length > 0 &&
        sessionId.length <= maxSessionIdLength
      )
        openConversation(sessionId);
    }
  );
  ipcMain.on(channels.setInteractive, (event, value: unknown) => {
    if (trusted(event) && typeof value === "boolean") interactive(value);
  });
  ipcMain.on(channels.setSize, (event, value: unknown) => {
    if (!trusted(event)) return;
    const size = sizeFrom(value);
    if (size) resize(size);
  });
  ipcMain.on(channels.drag, (event, value: unknown) => {
    if (!trusted(event)) return;
    const input = dragFrom(value);
    if (input) drag(input);
  });
  return (surface = "overlay") => {
    if (surface !== "desktop") {
      ++recallSequence;
      recallTargets = undefined;
      overlayRequests.activity.cancel();
      overlayRequests.summaries.cancel();
      overlayRequests.preview.cancel();
    }
    if (surface !== "overlay") {
      desktopRequests.activity.cancel();
      desktopRequests.summaries.cancel();
      desktopRequests.preview.cancel();
      if (surface !== "kin") cancelPageSummaryRefreshes();
    }
  };
};
